//! `extract_document` / `read_attachment` (docs/BRIDGE.md, "Attachments").
//!
//! Fixtures in `tests/fixtures/` were generated for these tests:
//! - `report.pdf`: two A6 pages of mixed Chinese / English text (Chromium
//!   print-to-PDF, so CID fonts with ToUnicode maps, like real-world PDFs);
//! - `scanned.pdf`: one page whose text exists only as an image (no text layer);
//! - `notes.docx`: a short Word file (macOS `textutil`).
//!
//! Other inputs (images, text, odd files) are built in the tests.

use std::path::PathBuf;

use base64::Engine as _;
use prism_bridge::documents::{self, extract_document};
use prism_bridge::mock::MockBridge;
use prism_bridge::Handler;
use serde_json::{json, Value};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn bytes(name: &str) -> Vec<u8> {
    std::fs::read(fixture(name)).unwrap()
}

fn err_code(e: &str) -> String {
    serde_json::from_str::<Value>(e)
        .map(|v| v["code"].as_str().unwrap_or("").to_string())
        .unwrap_or_default()
}

#[test]
fn pdf_text_by_page() {
    let x = extract_document("report.pdf", &bytes("report.pdf")).unwrap();
    assert_eq!(x.kind, "pdf");
    assert_eq!(x.pages, Some(2));
    assert!(!x.truncated);
    assert!(x.text.contains("Quarterly report"), "{}", x.text);
    assert!(x.text.contains("季度報告"), "CJK text lost: {}", x.text);
    assert!(x.text.contains("--- page 2 ---"));
    assert!(x.text.contains("Kaohsiung"));
}

#[test]
fn scanned_pdf_is_no_text() {
    let e = extract_document("scanned.pdf", &bytes("scanned.pdf")).unwrap_err();
    assert_eq!(e.code, "no_text");
    assert_eq!(err_code(&e.to_bridge()), "no_text");
}

#[test]
fn docx_paragraphs() {
    let x = extract_document("notes.docx", &bytes("notes.docx")).unwrap();
    assert_eq!(x.kind, "docx");
    assert!(x.text.starts_with("會議紀錄 Meeting notes"), "{}", x.text);
    assert!(x.text.contains("Decision: ship v0.2 next week."));
    assert!(x.text.contains("Alice"));
}

#[test]
fn bad_and_unsupported_documents() {
    assert_eq!(
        extract_document("x.pdf", b"not a pdf at all")
            .unwrap_err()
            .code,
        "bad_file"
    );
    assert_eq!(
        extract_document("x.pdf", b"%PDF-1.7\ngarbage")
            .unwrap_err()
            .code,
        "bad_file"
    );
    assert_eq!(
        extract_document("x.doc", b"\xD0\xCF\x11\xE0 old word")
            .unwrap_err()
            .code,
        "unsupported"
    );
    assert_eq!(
        extract_document("x.zip", b"PK\x03\x04 a zip")
            .unwrap_err()
            .code,
        "unsupported"
    );
    // A zip named .docx without a Word body.
    let mut buf = Vec::new();
    {
        let mut z = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        z.start_file(
            "hello.txt",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        std::io::Write::write_all(&mut z, b"hi").unwrap();
        z.finish().unwrap();
    }
    assert_eq!(
        extract_document("fake.docx", &buf).unwrap_err().code,
        "bad_file"
    );
}

#[test]
fn long_documents_are_capped() {
    // A Word body far over the cap (stored, uncompressed zip).
    let para = "<w:p><w:r><w:t>".to_string() + &"長".repeat(1000) + "</w:t></w:r></w:p>";
    let xml = format!(
        "<w:document xmlns:w=\"w\"><w:body>{}</w:body></w:document>",
        para.repeat(documents::TEXT_CAP / 1000 + 20)
    );
    let mut buf = Vec::new();
    {
        let mut z = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        z.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        std::io::Write::write_all(&mut z, xml.as_bytes()).unwrap();
        z.finish().unwrap();
    }
    let x = extract_document("long.docx", &buf).unwrap();
    assert!(x.truncated);
    assert_eq!(x.text.chars().count(), documents::TEXT_CAP);
    assert!(x.chars > documents::TEXT_CAP);
}

#[test]
fn read_attachment_kinds() {
    let dir = tempfile::tempdir().unwrap();
    // Image (by magic, whatever the name says).
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR....";
    std::fs::write(dir.path().join("shot.bin"), png).unwrap();
    let v = documents::read_attachment(&dir.path().join("shot.bin")).unwrap();
    assert_eq!(
        (v["kind"].as_str(), v["mime"].as_str()),
        (Some("image"), Some("image/png"))
    );
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(v["data"].as_str().unwrap())
            .unwrap(),
        png
    );
    // Text / code: UTF-8 with BOM, UTF-16LE.
    std::fs::write(dir.path().join("main.rs"), "\u{feff}fn main() {}\n// 你好").unwrap();
    let v = documents::read_attachment(&dir.path().join("main.rs")).unwrap();
    assert_eq!(
        (v["kind"].as_str(), v["text"].as_str()),
        (Some("text"), Some("fn main() {}\n// 你好"))
    );
    assert_eq!(v["truncated"], false);
    let utf16: Vec<u8> = [0xFF, 0xFE]
        .into_iter()
        .chain("hi 台灣".encode_utf16().flat_map(|u| u.to_le_bytes()))
        .collect();
    std::fs::write(dir.path().join("note.txt"), utf16).unwrap();
    assert_eq!(
        documents::read_attachment(&dir.path().join("note.txt")).unwrap()["text"],
        "hi 台灣"
    );
    // No extension, looks like text.
    std::fs::write(dir.path().join("LICENSE"), "MIT License\n").unwrap();
    assert_eq!(
        documents::read_attachment(&dir.path().join("LICENSE")).unwrap()["kind"],
        "text"
    );
    // Documents by path.
    let v = documents::read_attachment(&fixture("report.pdf")).unwrap();
    assert_eq!(
        (v["kind"].as_str(), v["pages"].as_u64()),
        (Some("pdf"), Some(2))
    );
    assert_eq!(
        documents::read_attachment(&fixture("scanned.pdf"))
            .unwrap_err()
            .code,
        "no_text"
    );
    // Binary / missing / folder.
    std::fs::write(dir.path().join("blob.dat"), [0u8, 1, 2, 3, 0, 255]).unwrap();
    assert_eq!(
        documents::read_attachment(&dir.path().join("blob.dat"))
            .unwrap_err()
            .code,
        "unsupported"
    );
    assert_eq!(
        documents::read_attachment(&dir.path().join("nope.txt"))
            .unwrap_err()
            .code,
        "not_found"
    );
    assert_eq!(
        documents::read_attachment(dir.path()).unwrap_err().code,
        "unsupported"
    );
}

/// The commands as the UI calls them, through the mock bridge (the real
/// bridge dispatches to the same function).
#[tokio::test]
async fn bridge_commands() {
    let m = MockBridge::new(std::sync::Arc::new(|_| {}));
    let by_path = m
        .call("extract_document", json!({"path": fixture("report.pdf")}))
        .await
        .unwrap();
    assert_eq!(
        (by_path["kind"].as_str(), by_path["pages"].as_u64()),
        (Some("pdf"), Some(2))
    );
    let data = base64::engine::general_purpose::STANDARD.encode(bytes("notes.docx"));
    let by_bytes = m
        .call(
            "extract_document",
            json!({"name": "notes.docx", "data": data}),
        )
        .await
        .unwrap();
    assert_eq!(by_bytes["kind"], "docx");
    assert!(by_bytes["text"].as_str().unwrap().contains("Meeting notes"));
    // A data: URL prefix is accepted too.
    let url = format!(
        "data:application/pdf;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes("scanned.pdf"))
    );
    let e = m
        .call("extract_document", json!({"name": "scan.pdf", "data": url}))
        .await
        .unwrap_err();
    assert_eq!(err_code(&e), "no_text");
    let e = m
        .call("extract_document", json!({"name": "x.pdf", "data": "%%%"}))
        .await
        .unwrap_err();
    assert_eq!(err_code(&e), "bad_file");
    let e = m
        .call(
            "read_attachment",
            json!({"path": "/definitely/not/here.png"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err_code(&e), "not_found");
    let v = m
        .call("read_attachment", json!({"path": fixture("notes.docx")}))
        .await
        .unwrap();
    assert_eq!(v["name"], "notes.docx");
    assert_eq!(v["kind"], "docx");
}
