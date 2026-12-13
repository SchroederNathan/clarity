// File-only, on-device recognition for the voice eval. Requires macOS 26+
// and an installed SpeechTranscriber model. stdout is a list of final phrases,
// each with the native top hypothesis first, followed by its alternatives.
import AVFoundation
import Foundation
import Speech

struct Segment: Encodable {
    let segment: String
    let startTimeMillis: Int
    let endTimeMillis: Int
    let confidence: Double?
}

struct Hypothesis: Encodable {
    let transcript: String
    let confidence: Double
    let segments: [Segment]

    @available(macOS 26, *)
    init(_ text: AttributedString) {
        transcript = String(text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        var timed: [Segment] = []
        var total = 0.0
        for (time, range) in text.runs[\.audioTimeRange] {
            let word = String(text[range].characters).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let time, !word.isEmpty else { continue }
            let confidence = text[range].transcriptionConfidence
            total += confidence ?? 0
            timed.append(Segment(
                segment: word,
                startTimeMillis: Int((time.start.seconds * 1000).rounded()),
                endTimeMillis: Int((time.end.seconds * 1000).rounded()),
                confidence: confidence
            ))
        }
        confidence = timed.isEmpty ? 0 : total / Double(timed.count)
        // The aligner reads timed text instead of the transcript. Fall back to
        // the transcript if a span is missing or splits a contraction.
        segments = timed.map(\.segment).joined(separator: " ") == transcript ? timed : []
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("apple-speech: \(message)\n".utf8))
    exit(1)
}

@available(macOS 26, *)
func transcribe(path: String, language: String, hints: [String]) async throws -> [[Hypothesis]] {
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)),
          await SpeechTranscriber.installedLocales.contains(locale) else {
        fail("No installed SpeechTranscriber model for \(language).")
    }
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let transcriber = SpeechTranscriber(
        locale: locale, transcriptionOptions: [], reportingOptions: [.alternativeTranscriptions],
        attributeOptions: [.audioTimeRange, .transcriptionConfidence]
    )
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    if !hints.isEmpty {
        let context = AnalysisContext()
        context.contextualStrings[.general] = hints
        try await analyzer.setContext(context)
    }
    let results = transcriber.results
    try await analyzer.start(inputAudioFile: file, finishAfterFile: true)

    var phrases: [[Hypothesis]] = []
    for try await result in results where result.isFinal {
        var seen: Set<String> = []
        var choices: [Hypothesis] = []
        for text in [result.text] + result.alternatives {
            let choice = Hypothesis(text)
            guard !choice.transcript.isEmpty, seen.insert(choice.transcript).inserted else { continue }
            choices.append(choice)
            if choices.count == 5 { break } // Practice requests maxAlternatives: 5.
        }
        if !choices.isEmpty { phrases.append(choices) }
    }
    return phrases
}

let args = CommandLine.arguments
guard (2...4).contains(args.count) else { fail("usage: apple-speech input.wav [locale [hints-json]]") }
if #available(macOS 26, *), SpeechTranscriber.isAvailable {
    do {
        let hints = args.count == 4 ? try JSONDecoder().decode([String].self, from: Data(args[3].utf8)) : []
        let phrases = try await transcribe(
            path: args[1], language: args.count >= 3 ? args[2] : "en-US", hints: hints
        )
        FileHandle.standardOutput.write(try JSONEncoder().encode(phrases))
    } catch {
        fail("\(args[1]): \(error)")
    }
} else {
    fail("On-device transcription requires macOS 26+ and Apple silicon.")
}
