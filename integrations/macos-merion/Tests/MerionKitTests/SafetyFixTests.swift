// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import XCTest
@testable import MerionKit

/// Redirects from one URL to another host, and records every URL it was asked for.
private final class Redirecting: URLProtocol {
    nonisolated(unsafe) static var asked: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.asked.append(request.url?.host ?? "")
        if request.url?.host == "keep.invalid" {
            let to = URL(string: "https://other.invalid/v1/demos")!
            let r = HTTPURLResponse(url: request.url!, statusCode: 307, httpVersion: "HTTP/1.1", headerFields: ["Location": to.absoluteString])!
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: to), redirectResponse: r)
            client?.urlProtocol(self, didReceive: r, cacheStoragePolicy: .notAllowed)
        } else {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"demos":[]}"#.utf8))
        }
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class SafetyFixTests: XCTestCase {
    func testRedirectsStayOnTheChosenHost() {
        func allows(_ a: String, _ b: String) -> Bool { SameOriginRedirects.allows(from: URL(string: a), to: URL(string: b)) }
        XCTAssertTrue(allows("https://keep.example/a", "https://KEEP.example:443/b"))
        XCTAssertFalse(allows("https://keep.example/a", "https://other.example/a"))
        XCTAssertFalse(allows("https://keep.example/a", "http://keep.example/a"))
        XCTAssertFalse(allows("http://127.0.0.1:9096/a", "http://127.0.0.1:9097/a"))
    }

    func testTheClientDoesNotFollowARedirectToAnotherHost() async throws {
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [Redirecting.self]
        Redirecting.asked = []
        let client = try MerionClient(baseURL: URL(string: "https://keep.invalid")!, token: "t", session: URLSession(configuration: config))
        do { _ = try await client.demos(); XCTFail("the redirect was followed") } catch {}
        XCTAssertEqual(Redirecting.asked, ["keep.invalid"])
    }

    func testTheDefaultSessionKeepsNothingOnDisk() {
        XCTAssertEqual(MerionClient.privateSession.configuration.urlCache?.diskCapacity ?? 0, 0)
    }

    func testCleartextIsFlaggedOnlyForOtherMachines() {
        XCTAssertTrue(HostSafety.isCleartextRemote("http://192.168.1.4:9096"))
        XCTAssertTrue(HostSafety.isCleartextRemote("http://127.evil.example"))
        XCTAssertFalse(HostSafety.isCleartextRemote("http://127.0.0.1:9096"))
        XCTAssertFalse(HostSafety.isCleartextRemote("http://localhost"))
        XCTAssertFalse(HostSafety.isCleartextRemote("https://keep.example"))
    }

    func testCodesAreMaskedBeforeAfterAndOnTheNextLine() {
        for text in ["482913 is your verification code.", "Your code is:\n\n482913", "OTP: 482913"] {
            XCTAssertFalse(Redactor.redact(text, options: .codes).text.contains("482913"), text)
        }
        for text in ["Spinach 1200 g", "barcode 12345", "shopping in 2026"] {
            XCTAssertEqual(Redactor.redact(text, options: .codes).text, text)
        }
    }

    func testDatesWithTimesAreKeptAndVeryLongNumbersAreMasked() {
        let dated = "On 2026-09-01 10:30 we met"
        XCTAssertEqual(Redactor.redact(dated, options: .longNumbers).text, dated)
        XCTAssertEqual(Redactor.redact("ref 1234567890123456789012", options: .longNumbers).text, "ref ••••9012")
    }

    func testNewerKeyShapesAreFound() {
        XCTAssertFalse(SecretScan.scan(text: "sk-" + "ant-api03-" + String(repeating: "aB3_", count: 10)).isEmpty)
        XCTAssertFalse(SecretScan.scan(text: "github_" + "pat_" + String(repeating: "a1_B", count: 12)).isEmpty)
        XCTAssertTrue(SecretScan.scan(text: "a task-list-of-things-to-do-before-the-end-of-the-week").isEmpty)
    }

    func testUploadFindingsCoverSecretsAndSize() throws {
        let env = try Fixture.tempFile(".env", "A=1")
        let big = try Fixture.tempFile("big.txt", String(repeating: "x", count: 1_100_000))
        XCTAssertEqual(UploadCheck.findings(for: [env, big], warnMB: 1), [".env: an environment file (file name)", "big.txt: larger than 1 MB"])
    }

    func testOnlySolvorsOwnCopiesAreDiscarded() throws {
        let mine = try WorkFiles.write("secret mail", named: "../clipboard.txt")
        let theirs = try Fixture.tempFile("clipboard.txt", "keep me")
        XCTAssertTrue(WorkFiles.owns(mine)); XCTAssertFalse(WorkFiles.owns(theirs))
        WorkFiles.discard(mine); WorkFiles.discard(theirs)
        XCTAssertFalse(FileManager.default.fileExists(atPath: mine.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: theirs.path))
    }

    func testAReportNeverOverwritesAFile() throws {
        let file = try Fixture.tempFile("report.pdf", "x")
        XCTAssertEqual(ReportPath.unused(beside: file).lastPathComponent, "report.keep.md")
        try "mine".write(to: ReportPath.unused(beside: file), atomically: true, encoding: .utf8)
        XCTAssertEqual(ReportPath.unused(beside: file).lastPathComponent, "report-2.keep.md")
    }

    func testDigestAndHistorySearch() throws {
        XCTAssertEqual(Digest.markdown([("a.csv", "one\n"), ("b.csv", "two")]), "# a.csv\n\none\n\n---\n\n# b.csv\n\ntwo\n")
        let a = try JSONDecoder.keep.decode(Artifact.self, from: Data(#"{"id":"1","title":"summary.md","kind":"md","body":"Total due 40 EUR","metadata":{"demo":"invoices","filename":"march.pdf"}}"#.utf8))
        for q in ["", "march", "INVOICES", "40 eur", "summary"] { XCTAssertTrue(a.matches(q), q) }
        XCTAssertFalse(a.matches("april"))
    }
}
