// File-only, on-device recognition for the voice eval. Requires macOS 26+
// and an installed SpeechTranscriber model. stdout is one JSON hypothesis.
import AVFoundation
import Foundation
import Speech

struct Segment: Encodable {
    let segment: String
    let startTimeMillis: Int
    let endTimeMillis: Int
}

struct Hypothesis: Encodable {
    let transcript: String
    let segments: [Segment]
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("apple-speech: \(message)\n".utf8))
    exit(1)
}

@available(macOS 26, *)
func transcribe(path: String, language: String) async throws -> Hypothesis {
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)),
          await SpeechTranscriber.installedLocales.contains(locale) else {
        fail("No installed SpeechTranscriber model for \(language).")
    }
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let transcriber = SpeechTranscriber(
        locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange]
    )
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let results = transcriber.results
    try await analyzer.start(inputAudioFile: file, finishAfterFile: true)

    var phrases: [String] = []
    var segments: [Segment] = []
    for try await result in results where result.isFinal {
        let text = result.text
        phrases.append(String(text.characters).trimmingCharacters(in: .whitespacesAndNewlines))
        for (time, range) in text.runs[\.audioTimeRange] {
            let word = String(text[range].characters).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let time, !word.isEmpty else { continue }
            segments.append(Segment(
                segment: word,
                startTimeMillis: Int((time.start.seconds * 1000).rounded()),
                endTimeMillis: Int((time.end.seconds * 1000).rounded())
            ))
        }
    }
    // Clarity uses segments in place of the transcript when present. Never
    // discard untimed words or split contractions at an attribute boundary.
    let transcript = phrases.joined(separator: " ")
    if segments.map(\.segment).joined(separator: " ") != transcript {
        segments.removeAll()
    }
    return Hypothesis(transcript: transcript, segments: segments)
}

let args = CommandLine.arguments
guard (2...3).contains(args.count) else { fail("usage: apple-speech input.wav [locale]") }
if #available(macOS 26, *), SpeechTranscriber.isAvailable {
    do {
        let hypothesis = try await transcribe(path: args[1], language: args.count == 3 ? args[2] : "en-US")
        FileHandle.standardOutput.write(try JSONEncoder().encode(hypothesis))
    } catch {
        fail("\(args[1]): \(error)")
    }
} else {
    fail("On-device transcription requires macOS 26+ and Apple silicon.")
}
