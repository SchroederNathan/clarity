# Voice evaluations

Use the scripted suite to isolate Clarity's judgments. Add audio to see how
recognition changes those judgments. Keep human recordings separate because
the voice synthesizer can also make mistakes.

## Run a batch

Run from the repository root after `bun install --frozen-lockfile`.

| Command | Input and purpose |
| --- | --- |
| `bun run test:voice` | Offline regression suite included in `bun run test`. No speech engine required. |
| `bun run eval:voice` | Fresh random seed, ten speakers, five sessions each. Uses the intended transcript and synthetic timings. |
| `bun run eval:voice --seed 42 --sessions 50 --strict` | Reproducible 500-session check. |
| `bun run test:voice:audio` | Check noise, silence, timing and a fixed clean take through Apple recognition. |
| `bun run eval:voice --audio --seed 1337` | Synthesize and transcribe 50 WAV files. |
| `bun run eval:voice --audio --rotate-voices --sessions 10` | Test every reading profile with each of the ten synthetic voices. |
| `bun run eval:voice --audio --contrasts` | Give each of ten voices a clean read and a second read with five similar-sounding words swapped. |
| `bun run eval:voice --audio --varied-contrasts --sessions 8` | Check 20 different word pairs in four sentence patterns per voice. |
| `bun run eval:voice --audio --verify-render --single-contrasts --sessions 48` | Compare 240 pairs of recordings with one changed word per sentence. |
| `bun run eval:voice --audio --paired-omissions --sessions 10` | Give each voice five clean passages and five versions with matching short words skipped. |
| `bun run eval:voice --audio --paired-gaps --sessions 12` | Give each voice six pairs of readings with three to eight consecutive words missing from the second reading. |
| `bun run eval:voice --audio --verify-render --paired-openings --sessions 24` | Compare 120 complete sentences with readings that start three to eight words late. |
| `bun run eval:voice --paired-endings --sessions 36` | Test each skip length with three, four and five words left to read. Add `--audio` for local speech recognition. |
| `bun run eval:voice --audio --paired-mixed --sessions 24` | Compare the same word change with and without a skipped phrase. Six groups per voice cover skips of three to eight words. |
| `bun run eval:voice --audio --verify-render --paired-mixed --opening --sessions 24` | Record the four versions with the skip at the start. Test whether a later word change is still caught when the reader starts late. |
| `bun run eval:voice --audio --speaker sarah --session 5 --seed 42` | Regenerate just one take. |
| `bun run eval:voice --retranscribe <directory>` | Run Apple recognition again on the identical saved audio. |
| `bun run eval:voice --replay <audio run or take> --phrases` | Compare basic results from each saved Apple callback with the complete transcript. |
| `bun run eval:voice:human` | Fetch and verify ten LibriSpeech controls on first use, then run Apple recognition locally. |
| `bun scripts/voice/probe-omissions.ts <human run directory> [--seed N]` | Test skipped words locally using the saved human hypotheses. |
| `bun scripts/voice/probe-gaps.ts <human run or take> [--seed N] [--passage-gaps] [--opening]` | Add a short phrase to the reference and check whether basic feedback resumes at the right word. |
| `bun scripts/voice/probe-mixed.ts <human run or take> [--seed N] [--opening] [--passage-gaps] [--word-pairs FILE]` | Check a skipped phrase and a separate word change together, with controls for both edits. |
| `bun scripts/voice/probe-stops.ts <human run or take> [--seed N]` | Extend the prompt after the recording ends and check for credit on unread words. |
| `bun scripts/voice/probe-substitutions.ts <human run or take> [--seed N] [--word-pairs FILE]` | Change one reference word per eligible human control and compare basic judgments on the same audio. |
| `bun scripts/voice/probe-stream.ts <scripted run or take> [--seed N]` | Split a saved script into timed recognition updates and check the final feedback offline. |
| `bun scripts/voice/probe-clock.ts <audio run or take>` | Check whether the iOS timestamp conversion affects scoring on saved Apple phrases. |
| `bun scripts/voice/probe-coverage.ts <saved synthetic Azure run or take>` | Withhold word scores and whole clips in memory. Check fallback judgments and timing offline. |
| `bun scripts/voice/probe-pace.ts <audio run or take> [--seed N]` | Add randomized quiet time to a saved reading and check basic pace and pauses offline. |

A speaker's identity, voice and habits persist across runs. A seed, speaker ID
and one-based session number select the passage, rate, difficulty and events.
Selecting a single speaker leaves all those choices intact. New seeds explore
new combinations. Save the run directory to preserve the exact inputs across
generator changes, OS upgrades and model updates.

Use `--rotate-voices` to check whether a result depends on a particular
voice. The seed and session select a different voice and matching Azure
locale in a ten-session cycle. Each session uses all ten voices once
across the full group. The script, injected mistakes and pace stay with
the original profile. Use the same seed without the flag to compare the
usual voices. Rotated summaries group results by both profile (`speakers`)
and synthesizer (`voices`). Paired runs already exercise every voice
and keep the same voice on both sides. Choose just one of `--rotate-voices`,
`--contrasts`, `--varied-contrasts`, `--single-contrasts`, `--paired-omissions`, `--paired-gaps`,
`--paired-openings`, `--paired-endings` and `--paired-mixed`.

Use `--varied-contrasts` to check a change on different words from the
original `--contrasts` drill. Each eight-session block contains four clean
readings and four changed readings with five swaps apiece. Each voice
covers the 20 pairs once per block. The seed changes order, direction,
timing and sentence assignment. Both drills report `pairedTargets`.

Use `--single-contrasts` to isolate one changed word. Odd sessions are
controls. The next session keeps the same reference, voice, requested rate
and planned word timings. Only one interior word changes. Each 48-session
block covers 24 pairs per voice in 12 sentence patterns. Every pair runs
in both directions across the ten voices, with five voices per direction.
The seed shuffles the words, sentences and direction assignments.

Without `--audio`, the runner feeds the intended words and times straight
to the scorer. With local audio, use `--replay <directory> --phrases` to
check how final Apple phrases affect the same recordings. Look at
`pairedTargets.alteredOnly` alongside the false flags on unchanged words.
A pair flagged on both takes cannot show that the scorer distinguished the
change. These pairs exercise initial consonant clusters and final consonants.
They do not measure every type of pronunciation error.

Paired modes default to two sessions per voice, except for the four
readings in `--paired-mixed`. With `--paired-omissions`, all ten voices read
the same fast passage with the same short words removed in even sessions.
The control restores those words and keeps the other planned word
durations. Each pair tests at least one skip. Separate the number of
different passages from the number of times each passage is read.

With `--paired-gaps`, each voice reads at its usual pace. Every six pairs
cover all six gap lengths once. Each gap has at least four spoken words
on either side. The seed selects the passages, gap positions, order of
lengths and timing.

With `--paired-openings`, each voice reads 12 different sentences in a
24-session block. An odd session reads the full sentence. The following
even session skips its first three to eight words. Each skip length leaves
one short reading (four to eight words) and one longer reading (at least
nine words). The first spoken word never occurs in the skipped text.
The two recordings use the same voice and requested pace. Synthesizing
each separately lets the recognizer hear how the voice starts the shorter
reading. A replay with an edited reference alone cannot test that effect.

With `--paired-endings`, a speaker reads a single sentence twice. On the
second read they miss three to eight words and resume with just three to
five words left. Each block of 36 sessions covers all 18 combinations for
each speaker. Both recordings use the same voice, sentence, requested rate
and planned duration for each shared word.

With `--paired-mixed`, each group of four sessions uses the same voice,
prompt and requested pace. The first reading is clean. The second changes
one word. The third skips a phrase. The fourth includes both mistakes.
Compare `mixedTargets.withoutGap` (sessions 1 and 2) with
`mixedTargets.withGap` (3 and 4). Each `alteredOnly` is a change caught
on the altered version while its control passed. `pairedTargets` pools
both comparisons. `pairedOmissions` compares sessions 1 and 3, then 2 and 4.
An incomplete group contributes only the pairs actually recorded.

Add `--opening` to `--paired-mixed` to skip the first three to eight words.
The third and fourth takes begin with the same shorter sentence. Compare
the changed word in take 4 with its counterpart in take 3. If both get a
warning, the app may have lost its place. This does not count as a hit.
The same seed without `--opening` keeps the voice, requested pace, number
of skipped words and later word pair. The skipped phrase and its position
change, so compare each recording with its own control. Use the mixed
probe on saved audio to vary only the prompt.

All omission modes report `pairedOmissions` by word.
Check the readings with skips for flags on the words that follow.
Use `--replay <directory> --phrases` to see if the same problem occurs
when the recognizer finalizes the following words in separate updates.

Scripted replay assumes perfect transcription. Each intended token has
confidence 1, including intentionally substituted words. Audio runs use
the recognizer's own confidence when available. A phrase average does
not establish confidence in each word of that phrase.

Use `probe-stream.ts` to vary where the recognizer commits each phrase
without changing the spoken words. The probe sends an incorrect interim
followed by corrected words. It tests both recognizers that send only new
words and those that repeat the full transcript. A separate seed controls
the split points. Reuse it with a single take to reproduce a failure.
The probe lists existing discrepancies under `baseline` and exits with
status 1 if splitting changes a reference verdict, replacement, event
error, pace or pause. It uses the usual one-word tolerance for event
locations. This checks final feedback only. It does not measure recognition
accuracy or live cursor timing.

| Speaker | What to look for |
| --- | --- |
| Alex | Fast reads with short words skipped |
| Sarah | Bursts of hesitation, especially at boundaries or longer words |
| James | Alternate words in minimal pairs, such as “tree” for “three” |
| Emma | Deliberate reads with long silences |
| Marcus | Repeated words |
| Olivia | Clean control |
| Daniel | More hesitation near the end |
| Sophia | Clean reads with variable background noise |
| Maya | More hesitation while warming up |
| Liam | Added discourse markers such as “well” and “like” |

## Inspect and replay

The runner prints an ignored directory under `output/voice-eval/`. Each
speaker has its own in-memory history. Nothing is saved to app accounts.

- `summary.json` groups discrepancies by speaker and lists the exact paths to
  replay. It also records skill estimates and recommended exercises. The app
  needs three scorable sessions before it chooses a weakest skill.
- Each `case.json` contains the reference, labels and inputs. Audio cases include
  the top transcript, timed alternatives, requested hints and a hash of the adjacent
  `recording.wav`. Detailed assessments include saved responses in `azure/`.
- Each `report.json` includes expected measurements, actual word verdicts,
  positions, insertions, audio chunks and the validated coaching payload.
  Synthesized cases include a second judgment on the intended transcript.

Run `bun run eval:voice --replay <directory>` on the whole batch or one case.
Replay reads the saved inputs and prints the new measurements without
rewriting the baseline or contacting speech services. A change to the audio
slice or reference invalidates the corresponding saved Azure response.
Plain `--replay` writes one JSON object to standard output, even when
`--strict` reports discrepancies. A single recording includes its
`judgment` alongside the totals. The command for replaying the first
finding goes to standard error.
For a new local Apple recognition pass, use `--retranscribe <directory>`.
This verifies WAV hashes and writes a new batch with fresh recognition.
It accepts synthetic or human recordings and never contacts Azure, even
when the input directory includes previous detailed assessments.
Use `--strict` to exit with status 1 on any judgment discrepancy. Exploration
reports discrepancies without failing by default. Setup and processing errors
always fail.

For recordings with saved Apple alternatives, `--replay <directory> --phrases`
prints two sets of basic results. `whole` uses the assembled transcript.
`streamed` feeds the stored final phrases to Practice in order. The output
includes changed reference judgments, differences in events or timing, and
counts for empty recordings and untimed callbacks. Both sides use the same
WAV and skip Azure even on a detailed archive. `--strict` checks the streamed
judgments against the labels. Use `--compare` separately to compare a
saved report with current scoring.

For a saved synthetic Azure batch, add `--cached` to `--replay <directory>
--phrases` to compare detailed feedback. Replay reads the saved responses
locally. The two paths must request identical audio slices and reference
words. Both totals exclude any reading where the callback sequence
changes the chunks or leaves no scorable speech. The `unavailable` list
records each excluded path and reason. Check that `whole.sessions` plus
the length of `unavailable` equals `inputs`. Callback counts include all
inputs. With `--strict`, an unavailable comparison also fails the run.
A missing or invalid response for the assembled transcript always fails.

For detailed feedback, a word finalized on its own can use the next
phrase to locate a possible substitution. Practice keeps the selected
words, the recognizer's original choice and any competing readings.
It checks them together against assessed words only. Unassessed words
keep their basic judgments. If the original transcript fits the passage
better even after giving the selected transcript the full confidence
bonus, detailed feedback uses the original. It keeps a word's alternatives
only when the word came from the first choice and its text and times
still match. This check happens after choosing the audio clips.

The check requires complete, nonoverlapping word times on one recording
and at most 256 words. A pending interim, a pause of 1.5 seconds or more,
or a revision to an earlier final keeps the original live evidence.

Basic pace also counts a timed attempt that initially looked like an
extra word. The usual check requires the completed reading to preserve two exact
matches at their original times and place that same audio next to an
exact match. A disputed word needs both neighbours. Fillers, markers,
echoes of a neighbour and ambiguous replacements inside asides do not
add attempts. The total cannot exceed the number of attempts in the
completed reading when this adjustment raises the pace.

An attempt can also earn basic word credit if two or three first-choice
words form a unique phrase in both the passage and the timed transcript.
At least one word must have four or more letters. Every word needs
confidence of at least 0.5. One word in a pair or two in a triple must
reach 0.75. Only those stronger words earn credit, with one exception.
A short connector like “the” in “before the end” can earn credit when
both neighbours reach 0.75. A repeated edge or an intervening live match
blocks the correction. This leaves the live cursor unchanged.

When a reader skips the first 2 to 12 words, Stop can locate a complete
ending even if the live cursor never moved. For example, if the reader
starts with “Several lamps shone brightly” and that is the entire last
sentence, only those four words can earn credit. The first spoken word
must be absent from the opening. The remaining text must match at least
four first-choice words exactly, each with its own time. Normally each
needs confidence of at least 0.75. A pause, a filler, a discourse marker
or an ambiguous ending blocks this correction. The recovered times can
anchor an assessment. Words already in the right positions keep their timing.

If just the last word has low confidence, the preceding words can
still locate the phrase. At least four strong words must come before
it and establish a unique ending on their own. The last word must still
match the text literally and have a positive confidence score. Stop
preserves its usual verdict, including a match established by replaying
the completed transcript. An unmatched last word keeps its original
timing and remains unmatched.

One interior word with confidence from 0.5 to below 0.75 can also sit
between two independently located pairs. In “bright lamps kept the
streets safe,” the reader can earn credit for “bright lamps” and “the
streets” even if “kept” is uncertain. Each pair must be unique in the
prompt and the transcript, contain a word of at least four letters and
reach 0.75 on both words. The ordinary replay decides the uncertain
word and the last word first. Both keep their verdicts and times. If
adding neighbours could give an unmatched connector such as “and”
credit, Stop leaves the ordinary replay in place.

With a less complete reading and the cursor still at the start, Stop can
instead use two nonoverlapping pairs of unique, literal first-choice words.
Each pair needs a word of at least four letters and both confidences must
reach 0.75. Each recovered word must keep its original start and end times.
A fuzzy match between the pairs stays unmatched.

An unrelated alternative at the start can prevent that alignment
correction. When the live and completed readings share fewer than two
exact matches, basic feedback can still recognize a continuous run of
four confirmed first-choice words. All four need their own times,
confidence of at least 0.75 and different spellings. At least two must
have four or more letters.

Two pairs can also support each other across one timed word attempt.
For example, if the reader says “gold leaves covered some winding paths
today” where the prompt says “gold leaves covered several winding paths
today,” the pairs “leaves covered” and “winding paths” can earn credit.
“Several” stays unmatched. Each pair needs a word of at least four letters.
A silent skip, extra speech between the pairs or a pair that would
finish the passage blocks this correction. Overlapping groups count
once per word toward pace. The opening gets no credit from the later
phrase. This form of basic credit alone cannot anchor an assessment clip.

A short update can place “the” inside a skipped phrase, leaving the
remaining words unmatched. At Stop, two independent timed phrases can
locate the reader after the skip. A short pair like “on the” needs a
third word to identify its position. A hesitation between the phrases
keeps its original time and counts once.

For a reading with a separate word change, try the mixed probe as well.
If Clarity has to move later matches, the complete transcript must fit
one unambiguous skip of 2 to 12 words and one disputed word. Every other
word must match literally at its own time. The first choices on either
side must identify the new position. At confidence 0.75 or higher,
Clarity can assign the disputed word to the attempted position.

With confidence above zero but below 0.75, Clarity can still restore
the surrounding words if the two words immediately before and the two
immediately after the attempt belong to confirmed phrases. The attempt
must already be unassigned. It stays that way and cannot decide where
the skip occurred. Missing or zero confidence blocks this correction.
In both cases, the attempt counts toward pace, the disputed word
receives no credit and the live cursor stays in place.

Some recognizers repeat the entire transcript with each final update.
Stop can make this same correction when the last update contains the
whole reading and every repeated word keeps its original time and
confidence. If the first word after the apparent skip also occurs
inside it, that word could belong between two shorter skips. Clarity
keeps the original placement in that case. A revised prefix, a switch
back to a partial update or conflicting alternatives also block this
correction. Use `probe-stream.ts` to compare both delivery patterns on
the same scripted reading.

A reader can finish the last sentence while the live cursor is still
in the preceding sentence. Before assessment, Clarity can include that
closing sentence in the same audio clip if two consecutive words earned
credit at Stop and match the trailing speech at the same times. One
credited word can suffice if the final word is unique in both the
passage and trailing speech, has at least four letters and confidence
of at least 0.9, and occurs exactly the expected number of words later.
Both checks require continuous timed speech that fits the 28-second
limit including padding. Including audio never gives a disputed word
basic credit. It can change the reference or clip and make a saved
assessment ineligible for comparison.

If only part of a reading gets a detailed assessment, the word breakdown
shows how many words it covered. A word marked `basicOnly` retains its
transcript verdict. It cannot count as a clear pronunciation. An explicit
omission still counts as assessed even without a numeric score.

Saved reports use the same speaking score and eligibility rules as Results.
The saved word format has no per-word source. In the archive, “Unmatched”
covers both an assessment omission and a transcript miss. A match without
a word score is labeled “Matched”. Reopening a report or syncing it from
another device does not turn that match into a pronunciation grade.

Expression uses the prosody scores from clips with mapped words and a
valid score between 0 and 100, weighted by their reference word counts.
If no clip qualifies, the report sets `intonationMeasured` to false.
The speaking score counts fluency once and excludes expression. The
reading contributes no expression sample to history or recommendations.
This also applies when replaying a saved provider response.

Older reports still have a numeric `intonation` field and no marker.
Two real measurements can be equal, so Clarity preserves those ratings.
New reports retain the numeric field for compatibility. On sync, Convex
returns the marker beside the JSON so older clients can still read it.
Deploy the updated Convex validators before releasing the client. An
older backend rejects the new field and the assessment stays queued
locally until a later sync.

The coaching request keeps its existing format for installed clients.
The server leaves the overall grade out of the prompt because it cannot
verify how the session ended. Basic coaching uses timing, fillers and
transcript matches. Freestyle uses the transcript excerpt when supplied.
Detailed coaching can use measured accuracy, fluency, completeness,
sounds and prosody flags. The prompt omits numeric intonation because
a report without a prosody score can carry a copy of the fluency score.

When a spoken word lacks a usable interval or a clip fails partway
through a reading, Clarity keeps the full reading's basic pace and pause
measurements. Missing assessment rows do not establish silence. Playback
remains available for words with valid times.

Use `probe-coverage.ts` to reproduce these failures without submitting audio.
Four replays withhold every fourth assessment row in turn, keeping the
word text to preserve alignment. Another replay per clip simulates a
missing response. Each assessed position must lose its detailed verdict
at least once. The probe checks that uncovered words use exactly their
basic feedback, that covered verdicts stay the same, and that missing
speech times fall back to the full reading's pace and pauses. When no
words can be assessed, the whole result reverts to basic feedback.
An invalid or missing cache entry fails the probe.

File recognition records no interim results or callback arrival times.
Replay estimates arrival from the last timed word or, for an untimed phrase,
its relative position in the recording. Word times are never filled in from
those estimates. This isolates phrase handling and does not reproduce
microphone conditions, interruptions or mobile recognition latency.

`probe-clock.ts` converts each saved start time and duration to seconds
and back separately, matching the arithmetic in the iOS speech module.
It holds the audio, transcripts and callback arrival times fixed.
`roundoff` counts segments whose raw timestamps changed, across all
alternatives. A difference in scoring, timing, insertions, clip selection
or evidence for detailed assessment fails the probe. A recording with
no timed segments appears under `unavailable` and also fails. The probe
runs offline and does not invoke the device recognizer.

At Stop, scoring can recover words that a recognition gap left out of the
passage. Two to four consecutive first choices must form a unique phrase in
both the passage and the timed transcript. To recover the entire phrase,
both ends need high confidence. A short connector such as “and” can have
lower confidence between them.

If a four-word phrase contains an uncertain content word, scoring can
still recover the confident words. At least two need high confidence,
including one with four or more letters. The uncertain word helps locate
the phrase but earns no credit. Overlapping phrases must agree on the
location of even the uncertain words. Existing matches and the positions
of hesitations stay intact.

A short update after a skip can also look like a substitution. Scoring can
reconsider that call when the complete first-choice transcript fits the
passage exactly around one unambiguous gap. Each spoken word has to keep
its original time.

A long skip can make the aligner discard a short ending even when it
heard the words correctly. At Stop, Clarity checks a path through the
last word if the final three words form a unique phrase in both readings.
Every word after the gap needs confidence of at least 0.5, with two at
0.75 or higher. An ending with only short words or a repetition such as
“side by side” needs confidence of 0.9 throughout. The path must account
for every spoken word at its original time and preserve the entire gap.
These checks leave the live reading cursor alone.

If the recognizer preferred “Eva” but Clarity selected “Ava” near the
start, a later skip can still be resolved. Both versions need valid
timing. The two words before the skip must be first choices with
confidence of at least 0.75, and the entire ending must consist of
first choices that pass the checks above. Every earlier word keeps its
original reading, timing and alternatives. A hesitation blocks this
correction.

The same check can resolve an apparent aside inside that ending.
For example, “like” in “swim like a fish” belongs to the passage.
Each word initially counted as an aside or filler and its immediate
neighbours must all follow the skip and have first-choice confidence
of at least 0.75. An extra “um” or a hesitation inferred only from an
alternative still blocks this correction.

In a reading with a separate mistake, a short callback can also put
“at” inside the skip before the reader finishes “time at which”. The
ordinary complete transcript must find two unchanged exact matches before
the gap and two distinct, confidently timed word pairs after it. A word
can move only into a confirmed pair at its original time. Each newly
matched word must be literal, and other matches keep their positions.
Pauses, fillers, discourse markers and reranked phrases block this
correction.

The first pair normally follows the skip immediately. In a reading
with one separate, confident word change, up to three short words can
come first, as in “are we to know where”. Each must match literally,
have at most three letters and reach 0.75 confidence. The skip must
have a unique location even without the changed word. Both words of
the first pair must come before that change.

When a word such as “before” appears twice, the last live match can
land on the earlier copy even though the reader skipped it. At Stop,
Clarity can move that one match to its later position at the same
timestamp. The complete reading must confirm a three-word phrase
containing it, a preceding pair and at least four more matches than
the live reading. The two words before the gap must remain exact.
An ending recovered during ordinary scoring stays intact, including
any separate word attempt. Unassigned digits before the repeated word
block the move because a date or fraction may represent several words.

For three- and four-digit numbers, the aligner checks complete English
readings such as “four hundred seventeen”, “four hundred seventeenth”
and “eighteen forty eight”. It accepts “forty-eight” as one display
word. A pause or sentence boundary breaks a spoken number. If the
passage says “four hundred and seventeen” and recognition returns
“417”, the number establishes the three numeric words. The optional
“and” remains unmatched because the transcript cannot establish it.
When a number arrives across final updates, Stop can reconsider that
number if the rest of the reading matches exactly at the same times.
For example, “eighteen forty” followed by “eight” can earn credit for
1848 or withdraw an early match for 1840.

When the last three to five words were treated as extra speech, one
different word can block an otherwise clear ending. Clarity can recover
two or more distinct first choices with confidence of at least 0.75
when they locate just one ending. For example, hearing “smooth green
stones” after a skip can restore “smooth” and “stones” in “smooth gray
stones”. The skip and “gray” remain unmatched. An intervening hesitation,
a pause or a repeated ending prevents this correction.

An alternative can also add one last word after the first choice ends.
Basic feedback withholds credit if that extension has no confidence or
confidence below 0.05 and either only approximately matches the next
word or takes no time beyond the first choice. Both transcripts must
agree on the start of the preceding word. Splitting its time between
two words, or continuing to speak, leaves the original judgment intact.

For a new failure, compare the script to the recognition result and listen to
the WAV. A discrepancy that reproduces with the intended transcript can be
investigated in alignment or scoring. A discrepancy confined to audio may
come from rendering, recognition or timings. Check the basic result against
the detailed result before attributing a problem to Azure. Add a focused
assertion to `scripts/voice/test-pipeline.ts` or the affected service's tests,
then replay the original batch and try a fresh seed.

## Compare scoring changes

Run `bun run eval:voice --replay <directory> --compare` for a single JSON
document. It includes the saved and replayed totals, plus each changed
reference word with its case path and zero-based display index. Check
`fixed` and `regressed` separately. Changes between two incorrect outcomes
or between two flags on a substitution count as `reclassified`.

When a matched target enters or leaves `alteredOnly`, `pairedChanges` lists
the number gained and lost, even if the total stays the same. Each entry
in `pairedChanges.changes` identifies the original reading (`control`), the
edited reading (`path`), the word index and both outcomes. For example,
moving from `alteredOnly` to `both` loses a detection because the original
word now gets a warning too. A skipped word must be labeled omitted to
count. These comparisons include basic fallback decisions. Check
`before.assessedOnly` and `after.assessedOnly` separately for coverage.
The field is absent if no paired detection changed. Adding `--strict`
still fails on any current discrepancy.

For a saved batch with known mistakes, run
`bun run eval:voice --replay <directory> --compare --fail-on-word-regression`.
The command prints the same JSON and exits with status 1 if any previously
correct reference word becomes incorrect or a pair loses a detection.
Two fixes and one new error still fail. An unchanged warning passes.
The check includes lost detections of scripted word changes in basic
feedback, even though a transcript alone cannot establish pronunciation.
It does not check timing, hesitation counts or service coverage. Adding
`--strict` also enforces the usual checks on the current run.

Comparison reads each saved report without writing to the run or calling
either provider. New reports include a SHA-256 hash of the entire
`case.json`, which includes the recording hash for audio cases. Older
reports count toward `legacyCasesWithoutHash`. The runner checks the
reference, labels and available measurements on those runs, but cannot
verify that every recognition alternative stayed identical. A missing
report or inconsistent input stops the comparison.

1. Save the first batch. Compare revisions on the same WAVs and native
   recognition results with `--replay`. The same seed reproduces the
   script, but macOS can render different audio bytes each time.
2. Review clean flags alongside missed skips, paired swaps and event
   locations. A rule that always approves a word can look excellent on
   clean speech. Check that both halves of each pair were assessed.
3. Run `bun run eval:voice --audio` and `bun run eval:voice --audio --contrasts`
   without a seed to try unseen cases. Record the printed seeds and keep
   those results separate from the recordings used to choose a rule.
   Scripted runs isolate scoring logic. They bypass speech recognition.
4. For detailed feedback, use the capped Azure commands below. Test
   independent human recordings locally as a separate control. A passage
   transcript alone cannot establish which sounds a person pronounced
   correctly or where they hesitated.

Detailed word verdicts combine the live alignment with Azure's word and
sound evidence. The app retains Azure's original numeric estimates.
When the passage selector prefers another transcript, only words also
supported at the same position in the native first choice can clear a
pronunciation flag. A low sound score without a phoneme name cannot
establish which sound the speaker made. Actual word swaps can still get
full marks from the reference-guided recognizer.

An uncertain word between two independently recognized words can also
have a one-word alternative. Clarity checks for a matching sound change
before flagging the attempt. This leaves the transcript, timings and
basic alignment intact. For a specific sound correction, the first
phoneme candidate must score higher than every other candidate. Tied
or out-of-order winners provide no reliable sound name.

For a one-syllable word, the two recognizers can agree on the first
consonant even when they disagree on the ending. For example, hearing
“beaks” for “peak” can support a correction from /b/ to /p/. This
requires a single replacement in the original transcript between two
exact first choices. The timed words must overlap by at least half the
longer duration. The first sound must be the only lowest score among
at least three named sounds, and the leading candidate must beat the
expected sound by at least 40 points. Clarity identifies only that
consonant and keeps the provider's word score.

## Read the metrics

- **Word error rate** divides transcript edits by the number of intended
  spoken words, including inserted material. This uses Apple's original
  top transcript. The `selected` field in each new audio report separately
  shows the transcript and edits after reranking. Normalization removes casing
  and most punctuation. A recognizer can expand a contraction and still
  produce the right Clarity judgment.
- **False flags** count reference positions labeled clean that Clarity marks
  omitted or mispronounced. The summary separates `falseOmissions` and
  `falseMispronunciations`. Omission precision, recall and F1 exclude
  controlled substitutions. Undefined rates are reported as null.
- **Readings with a false flag** show how often a reader would see at
  least one unwarranted word warning. `unchangedReadings` includes takes
  with at least one reference word and no scripted skip or substitution.
  A pause, filler or repetition can still occur. `withFalseFlags` counts
  affected readings once each. `affectedRate` divides that count by
  `sessions` and is null without eligible readings. `words` and
  `falseFlags` give the word totals for that same subset. In human
  recordings, the reference may itself differ from what was spoken.
- **Fillers and discourse markers** have separate counts and event metrics.
  Both assessment modes use the live aligner's insertion evidence. Within
  each take, a detection can match one injection of the same form within
  one matchable passage word of its expected position. This allows for a
  nearby recognition error. “You know” counts once, including “you no”
  when the aligner marked both words as a filler. Spelling variants such
  as “uhh” match “uh”. “Um” and “uh” remain distinct.
  If the recognizer splits a filler across two final updates, Stop can
  count the pair even when the reader missed another word elsewhere.
  Both halves must be timed first choices and the only extras between
  two exact matches. A pause or a recording restart breaks the pair.
  A final alternative can also supply a single extra “uh” or “um” when
  all its other words match the selected phrase. Both surrounding words
  must align exactly at a unique boundary. For two copies of the same
  word, the words just outside the pair must also align exactly.
  When a different phrase was reranked, Stop can still check a
  hesitation between two final callbacks. The first choices on both
  sides must be exact. An alternative must split one of those words
  into the same word and a hesitation, with separate, adjacent times
  covering exactly the original span. This extra check requires a
  hesitation lasting at least 120 ms with word confidence at least 0.15.
  Conflicting alternatives or a nearby counted filler prevent the
  addition. Such insertions carry
  `alternativeOnly: true`. They have no timestamps and do not move the
  selected words, audio clips, pace or pause measurements.
  `judgment.events` lists the pairs, misses and extras. Strict runs flag
  event errors even when the totals agree. In `fillerEvents` and
  `markerEvents`, precision divides matched events by all detections,
  and recall divides matched events by all injections. Each speaker and
  the batch use pooled event counts. `fillerForms` and `markerForms`
  show matched, missed and extra events per normalized form. Check these
  to see whether one phrase accounts for most of the successes or misses.
  `ambiguousLocations` counts cases
  where an unmatched event falls on the other side of an identical
  reference phrase. For example, an extra “you know” can appear on
  either side of “you know”. These still count as location errors.
- **Pace** measures spoken reference positions per minute, including
  substitutions and excluding extra words. Audio expectations use the
  measured speech span. A difference over 8% is flagged. On a continuous
  recording with clear speech, basic results exclude quiet lead-in and
  trailing time of at least half a second, keeping a 60 ms margin.
  All internal pauses count toward pace. A single attempted word, a
  span under two seconds or a recording split by the pause button keeps
  the original active duration. Detailed results prefer assessed word timings.
- **Pauses** count internal gaps of at least 1.5 seconds. Audio expectations
  come from 10 ms energy windows in the WAV. A count mismatch or longest
  gap error over 300 ms is flagged. Noise can affect these estimates.
- **Pronunciation** is available only through detailed assessment. A scripted
  alternate tests whether the word is flagged. It supplies no verified phoneme
  label. `flaggedAlternates` counts flagged substitutions in the reported
  result. `basicFlaggedAlternates` shows what the live transcript flagged
  on the same takes, including in detailed runs. Basic alignment accepts some
  similar spellings, so `--strict` treats a missed alternate as a discrepancy
  only in detailed runs. Use `--compare --fail-on-word-regression` on a
  saved batch to protect earlier basic detections.
  Basic feedback labels an unrecognized word as **Unmatched**. The internal
  `omitted` count includes both genuine skips and recognition mismatches.
  Between two exact, timed matches, a confident first choice can identify
  a different short word. Examples include “light” for “right”, “play”
  for “pray”, “sit” for “seat”, “sock” for “shock” and “tin” for “thin”.
  This also covers a changed first consonant in “brick” versus “trick”
  and some different endings in three-letter words such as “bud” versus
  “bun” or “map” versus “mat”. The middle word needs confidence of at
  least 0.75 and both neighbours need at least 0.5. A nearby repeat,
  intervening insertion or pause blocks this check. Basic feedback keeps
  its spelling tolerance for pairs like “cup” and “cap” or “bat” and
  “bad”. The attempt still advances the cursor and contributes to pace.
  It supplies no sound-level judgment.
- **Paired targets** compare each swapped position with the same position in
  the clean read. Odd sessions are controls. The next even session uses the
  same voice, words, requested rate and planned timings with five changes.
  Only `alteredOnly` flags distinguish the swap correctly. `both` catches a
  judge that flags the same target regardless of what was said. `cleanOnly`
  and `neither` record the other two outcomes. Incomplete pairs do not
  contribute to this metric. Synthesis can vary between the two recordings.
- **Paired omissions** use the same four outcomes in `pairedOmissions`.
  A hit on the altered reading requires an omission verdict at the skipped
  word. A mispronunciation there counts as a miss. Either type of flag on
  the control counts against it. `assessedOnly.pairedOmissions` checks
  provider coverage on both recordings, as for swaps below.
- **Assessment coverage** reports the fraction of reference positions
  mapped to Azure word results. Positions that kept live fallback judgments
  count as missing. A row with only the word text preserves its place in
  the passage but supplies no verdict. An explicit verdict, numeric word
  or sound score, or valid audio span supplies word-level evidence. A
  response containing only placeholders fails the evaluation. Unanchored
  provider words are counted separately. Basic runs report null coverage.
- **Assessed targets** separate the app's end-to-end results above, which
  include live fallbacks, from targets with mapped Azure evidence. In
  detailed runs, `assessedOnly.omissions` reports detected skips and recall
  over assessed skips. `assessedOnly.alternates` reports flagged swaps over
  assessed swaps. Both report the excluded count as `missing`.
  `assessedOnly.pairedTargets.targets` requires mapped evidence on both
  recordings. Its `missingCleanOnly`, `missingAlteredOnly` and `missingBoth`
  count mutually exclusive gaps. A pair with no assessed targets reports
  zero targets. Without a matching control the pair metric is null.
  These verdicts still use the app's combined recognition and assessment
  logic. Basic runs report null for `assessedOnly`.

## Audio requirements and limits

Apple runs require Apple silicon, macOS 26 or later, a matching Swift SDK
and an installed English (US) SpeechTranscriber model. Synthesis uses the
system `say` voices and FFmpeg for tempo correction. All files are mono
16 kHz PCM16 WAVs. The fixed audio smoke test uses `--verify-render`.
It requires a newly synthesized WAV to match another render of the same
take. The last 32 hashes per take survive across runs in
`output/voice-eval/render-hashes/`. Each case records the current hashes
and whether the match came from a previous batch. An empty phrase or a
timeout during local `say` synthesis counts as one attempt and is recorded
as `null`. Neither can match a WAV. The first synthesis timeout can be
retried once within the eight attempts. The case records its one-based
position in `renderTimeoutAttempt`. A second timeout stops the run. This
retry only applies before recognition and assessment.

Within a take, a phrase between pauses stays fixed once
two independent syntheses produce identical samples. The assembled WAV
still has to repeat within eight attempts or the test stops before scoring.
Recognition runs once. Ordinary
audio batches use the first render unless you include this flag.

The macOS bridge uses `SpeechTranscriber` for saved files. The iOS app
uses `SFSpeechRecognizer` through `expo-speech-recognition`. The two
engines can return different text, timestamps and confidence scores.
The bridge requests the app's English (US) locale and vocabulary hints.
Apple's file transcriber may ignore hints. The runner saves
up to five native alternatives for each final phrase. It uses Practice's
passage-aware selector on those phrases, then compares the combined result
with the original top transcript before scoring. Replay of older runs uses
the single saved hypothesis. Microphone capture, interim results, mobile
recognition and device routing still need device QA.

The human download uses ten distinct readers from the
[LibriSpeech test-clean set](https://www.openslr.org/12/) by Vassil Panayotov,
Guoguo Chen, Daniel Povey and Sanjeev Khudanpur, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The downloader
fetches the clips via Hugging Face, converts FLAC to WAV using FFmpeg and
checks the transcript and PCM against pinned hashes. Source details are
saved in `output/voice-eval/librispeech/ATTRIBUTION.txt`. The transcripts
are normalized text. Listen before deciding whether a reader made an error.

The omission probe changes only the expected passage. It inserts one
common word at a time, choosing a random interior position away from any
identical neighbour. It reuses the original audio and recognition
alternatives, then runs the app's selector and scoring again. It exits
with status 1 for a missed skip or any newly flagged clean position.
The baseline flag count stays visible. Ten trials per recording test
alignment on that recording. The speaker and cadence stay the same.

The substitution probe chooses one similar-sounding replacement in each
eligible passage using only the seed, WAV hash and reference text. For
example, a recording of “turn right” is scored against both “turn right”
and “turn light”. The probe counts a success only when the original target
passes and the edited target is flagged. It reports the four paired
outcomes, new flags elsewhere and the number of ineligible recordings.
`whole` uses the complete transcript and `streamed` uses saved Apple
phrases when available. Either a failed pair or a new false flag exits
with status 1.

To test new vocabulary, pass `--word-pairs FILE` to the substitution or
mixed probe. The file replaces the built-in pairs for that run. Supply a
JSON array such as `[["brick", "trick"], ["pan", "pat"]]`. Each word must
contain only English letters and occur once across the file, ignoring
case. Either word can replace the other. The report includes the SHA-256
of the file bytes as `wordPairsHash`. Keep the file and the seed to repeat
the draw. The probe checks spelling and alignment, so choose words with
distinct pronunciations for the speakers being tested.

The gap probe adds three to eight words to the expected passage once
per eligible recording. Its seed and WAV hash select a phrase and an
interior position away from identical neighbours. A complete trial flags
every word of the unspoken phrase without adding flags elsewhere.
`omitted` and `missed` use the edited display positions. `before` and
`after` list new flags on either side of the gap in the original display
positions. `cleared` lists original flags that disappeared. All positions
start at zero and include punctuation-only tokens. An incomplete trial
in either whole or streamed scoring exits with status 1.

Both the gap and mixed probes accept `--opening`. This places the
skipped phrase before any punctuation, as if the reader started several
words late. The first spoken word cannot appear in the inserted phrase.
The report sets `gapPosition` to `opening`. In the gap probe, check
`detected` for the unspoken opening and `newAfter` for extra warnings
on the recorded speech. In the mixed probe, compare `withGap` and
`withoutGap` to see whether starting late hides a later word change.
Check `missedTogether` for skipped words that received credit.

Both the gap and mixed probes use the same six phrases by default.
With `--passage-gaps`, each recording draws one candidate per length
from Clarity's reading passages. Each phrase stays inside one sentence.
The probes reject phrases that repeat either boundary word. The mixed
probe also excludes both words in the planned change. The report records
`gapSource` as `passages` and saves each selected phrase and its position.
Pin the passage library as well as the seed to reproduce a draw. Only the
expected text changes. The WAV and saved recognition stay the same.

The mixed probe scores one recording four ways. It uses the original
passage, a skipped phrase, a similar word in place of a later word, and
both edits together. At least two spoken words separate the edits.
`withoutGap` and `withGap` compare the target word against its matching
control. A target flagged both times is `both`, even if the speaker did
say a different word. Only `alteredOnly` distinguishes the two prompts.
`lost` and `gained` count changes in that distinction after adding the gap.

`combinedFlags` lists unchanged words flagged when both edits are present.
`added` excludes flags already present on the original reading, and
`onlyTogether` also excludes flags seen with either edit alone. These
positions and the target index refer to the original passage. Omitted
and missed positions refer to the passage with the gap. A complete
trial distinguishes the target in both pairs, detects every skip both
times, and adds no flags elsewhere in the combined reading. Any incomplete
trial exits with status 1. Keep the whole and streamed results separate.

The early-stop probe appends an unread phrase to each passage with at
least five matchable words. A seed and the WAV hash determine whether
the new phrase stands alone or leads into a repeat of the last three to
five words. A near repeat changes one word. The probe reports the
appended display positions and any that received credit. It exits with
status 1 if any unread word passes or a previously accepted word becomes
unmatched. This checks what happens when the reader stops early, using
the same audio and timing for both prompts.

In the substitution, gap and early-stop probes, `baselineFlags` and `editedFlags`
list every flagged **unchanged** word in the original display positions.
The summaries count those flags. Compare each list across revisions.
For example, fixing a flag only in the original passage makes the same
flag look new in the edited trial even if its judgment stayed the same.

All human reference probes reject duplicate WAVs within a batch.
Recognition and its original vocabulary hints stay fixed. These trials
measure reference matching. The recordings provide no expert pronunciation labels.

The pace probe adds 0.5 to 3 seconds of silence or low background noise
before a reading, after it or both. The original samples, selected words
and their relative timing stay fixed. The probe compares basic feedback
on the two versions, even when the original run included Azure. It checks
for word and event changes, pace drift over 8%, missing pace, a change in
pause count or a longest pause change over 300 ms. Any discrepancy exits
with status 1. The printed seed reproduces the same delays for each WAV.
This measures stability under recording delays. It cannot tell whether
the original words per minute estimate was correct.

To use your own recordings, run `bun run eval:voice --corpus manifest.json`
with a JSON array like this one. Paths are relative to the manifest.

```json
[
  {
    "speaker": "reader01",
    "reference": "The exact words spoken in the recording.",
    "file": "reading.wav",
    "targetWpm": 150
  },
  {
    "speaker": "reader02",
    "reference": "We agree on the next step.",
    "file": "hesitation.wav",
    "fillers": [{ "text": "um", "afterMatchableIndex": 0 }]
  }
]
```

The second recording says “We um agree on the next step.” Keep “um” out
of the reference. Only evaluation uses the label, including the transcript
used for word error rate. List labeled “um” and “uh” events in spoken
order. Count words from zero, skipping punctuation-only tokens. Use -1
for a hesitation before the first word.

If the reader skipped words, keep the entire prompt in `reference`.
For example, a recording of “agree now” against “We all agree now” has
`"omittedMatchableIndices": [0, 1]`. Use the same zero-based numbering,
list each position once in increasing order and leave at least one spoken
word. Anchor a filler to the last word actually spoken, or use -1 at the
start. The recognizer gets the full prompt. The word error rate compares
its transcript with the words that were actually spoken. The omission
check separately tests whether Clarity identified the skips.
Use verbatim controls without skips or fillers for the reference probes.

To check that Clarity distinguishes a skip from a normal reading, give
two files the same `omissionPair` ID. Use a unique ID for each pair, the
same speaker and prompt, and label skips on only one member. The order
of files in the manifest does not matter.

```json
[
  {
    "speaker": "reader03",
    "reference": "We all agree now.",
    "omissionPair": "opening-1",
    "file": "complete.wav"
  },
  {
    "speaker": "reader03",
    "reference": "We all agree now.",
    "omissionPair": "opening-1",
    "file": "late-start.wav",
    "omittedMatchableIndices": [0, 1]
  }
]
```

The `pairedOmissions.alteredOnly` count includes a skipped word only
when the control passed at that position. Replaying a single take still
reports its own errors and leaves the pair comparison empty.

The target defaults to 150. Human recordings stay local and cannot
be combined with `--azure`. The runner copies audio
into the run directory. Keep recordings private and delete runs when done.

## Optional Azure assessment

`bun run eval:voice --audio --azure --seed 1337 --speaker james --session 1`
sends synthesized chunks directly to Azure Speech and can incur charges.
Provide `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` in the developer shell
or an owner-only, ignored `.env.local` in the checkout running Bun.
Do not use the `EXPO_PUBLIC_` prefix. The app uses the settings on Convex.
Only use a resource authorized for evaluation.
The cache is keyed by region, locale, assessment settings, reference and
WAV bytes. Replay requires no credentials. The offline suite exercises a
captured provider response. Neither mode requests paid coaching or measures
the quality of generated advice.

To compare scoring revisions on identical recordings, use
`bun run eval:voice --reassess <saved synthetic run> --azure --max-requests 10`.
This creates a new directory, checks the saved scripts against the generator
and verifies WAV hashes before making requests. It reuses matching assessments
from the source run first, then the regional cache. Only new audio slices or
references need a new request. Use trusted local synthetic runs only. Use
`--max-requests 0` to prohibit new requests. The same cap works on fresh
`--audio --azure` runs. A cache miss beyond the limit stops the run.
For ordinary offline checks, `--replay` still requires no Azure credentials.
