use super::*;
use std::io::Read;

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("ps5gl-diagnostics-test-{}-{}", std::process::id(), stamp()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn export_is_filtered_and_recovers_an_interrupted_writer() {
    let scratch = Scratch::new();
    let dir = &scratch.0;
    let first = dir.join("session-2026-12-18_11-23-59-000.jsonl");
    begin(dir, &first);
    assert!(recovery(dir).is_none());
    let record = json!({"type":"error","category":"timeout","game":"PRIVATE","image":"D:\\PRIVATE\\test.exe","url":"https://example.com?token=PRIVATE","extra":"Bearer PRIVATE","name":"PRIVATE","serial":"PRIVATE","path":"PRIVATE"});
    fs::write(
        &first,
        format!("{}\n{}\n{{\"incomplete\"", json!({"type":"start","info":{"version":"2.0.2"}}), record),
    )
    .unwrap();
    begin(dir, &dir.join("session-2030.jsonl"));
    assert_eq!(recovery(dir).unwrap(), first);
    let mut snapshot = recovered(&first).unwrap();
    assert_eq!(snapshot["native"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot["info"]["version"], "2.0.2");
    snapshot["controllers"] = json!({"pass":true,"allowed":["PRIVATE"]});
    snapshot["page"] = json!({"tiles":{"image":3}});
    let raw = dir.join("trace.raw.part");
    fs::write(&raw, b"invalid").unwrap();
    let output = write_bundle(dir, snapshot, Some(raw.clone())).unwrap();
    assert!(!raw.exists());
    assert_eq!(output["trace"], false);
    assert_eq!(output["traceStatus"], "filter or validation failed");
    let mut zip = zip::ZipArchive::new(File::open(dir.join(output["file"].as_str().unwrap())).unwrap()).unwrap();
    for file in [
        "summary.txt",
        "report.json",
        "errors.json",
        "session.jsonl",
        "controllers.json",
        "rendering.json",
        "system.json",
    ] {
        let mut data = String::new();
        zip.by_name(file).unwrap().read_to_string(&mut data).unwrap();
        assert!(!data.contains("PRIVATE"), "leaked through {file}");
        if file == "errors.json" {
            assert!(data.contains("timeout"));
        }
        if file == "rendering.json" {
            assert_eq!(serde_json::from_str::<Value>(&data).unwrap()["tiles"]["image"], 3);
        }
    }
    fs::write(dir.join("interrupted-v1"), "..\\settings.json").unwrap();
    assert!(recovery(dir).is_none());
}

#[test]
fn only_advanced_opens_the_debug_port() {
    for mode in [false, true] {
        for trace in [false, true] {
            assert_eq!(at_start(&json!({"debugMode":mode,"debugTrace":trace})), mode && trace);
        }
    }
}
