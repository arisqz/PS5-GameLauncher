//! Chromium traces include arbitrary URLs, script arguments, and user timing
//! labels. Export only timing records, known labels and numeric metrics. Process
//! one event at a time so a long trace never becomes an in-memory JSON tree.
use super::*;
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::de::{DeserializeSeed, Deserializer, Error, IgnoredAny, MapAccess, SeqAccess, Visitor};
use std::io::{BufReader, Read};

fn event(v: &Value) -> Option<Value> {
    let cat = v["cat"].as_str()?;
    if cat.contains("user_timing") || cat.contains("console") || cat.contains("screenshot") {
        return None;
    }
    let safe = |s: &str| s.len() <= 120 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:, -()<>".contains(&b));
    let name = v["name"].as_str()?;
    if !safe(cat) || !safe(name) {
        return None;
    }
    let mut out = json!({"cat":cat,"name":name,"ph":v["ph"].as_str()?.chars().next()?});
    for k in ["ts", "pid", "tid", "dur", "tdur", "tts", "id", "bind_id", "flow_in", "flow_out"] {
        if v[k].is_number() || v[k].is_boolean() {
            out[k] = v[k].clone();
        }
    }
    for k in ["id", "bind_id"] {
        if let Some(s) = v[k]
            .as_str()
            .filter(|s| s.len() <= 18 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit()))
        {
            out[k] = json!(s);
        }
    }
    let args = &v["args"];
    let mut kept = json!({});
    if matches!(name, "thread_name" | "process_name") {
        if let Some(label) = args["name"].as_str().filter(|s| {
            matches!(
                *s,
                "Browser"
                    | "Renderer"
                    | "GPU Process"
                    | "CrBrowserMain"
                    | "CrRendererMain"
                    | "CrGpuMain"
                    | "Compositor"
                    | "VizCompositorThread"
                    | "GpuMemoryThread"
                    | "IOThread"
                    | "DedicatedWorker thread"
            )
        }) {
            kept["name"] = json!(label);
        }
    }
    for k in [
        "frameSeqId",
        "layerTreeId",
        "usedHeapSizeBefore",
        "usedHeapSizeAfter",
        "sort_index",
        "frameId",
        "sequence_number",
    ] {
        if args[k].is_number() {
            kept[k] = args[k].clone();
        }
    }
    for k in [
        "lineNumber",
        "columnNumber",
        "scriptId",
        "nodeId",
        "statusCode",
        "encodedDataLength",
        "decodedBodyLength",
        "jsHeapSizeUsed",
        "nodes",
        "documents",
        "frameSeqId",
        "layerId",
        "timerId",
        "timeout",
        "duration",
        "width",
        "height",
    ] {
        if args["data"][k].is_number() {
            kept["data"][k] = args["data"][k].clone();
        }
    }
    out["args"] = kept;
    Some(out)
}

struct Filter<W>(W);
impl<'de, W: Write> DeserializeSeed<'de> for Filter<W> {
    type Value = usize;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<usize, D::Error> {
        d.deserialize_seq(self)
    }
}
impl<'de, W: Write> Visitor<'de> for Filter<W> {
    type Value = usize;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Chromium traceEvents")
    }
    fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<usize, A::Error> {
        let mut count = None;
        while let Some(k) = map.next_key::<String>()? {
            if k == "traceEvents" && count.is_none() {
                count = Some(map.next_value_seed(Filter(&mut self.0))?);
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        count.ok_or_else(|| A::Error::custom("missing events"))
    }
    fn visit_seq<A: SeqAccess<'de>>(mut self, mut seq: A) -> Result<usize, A::Error> {
        let mut count = 0;
        while let Some(v) = seq.next_element::<Value>()? {
            if let Some(safe) = event(&v) {
                if count > 0 {
                    self.0.write_all(b",\n").map_err(A::Error::custom)?;
                }
                serde_json::to_writer(&mut self.0, &safe).map_err(A::Error::custom)?;
                count += 1;
            }
        }
        Ok(count)
    }
}

pub(super) fn filter(input: impl Read, output: impl Write) -> std::io::Result<()> {
    let mut out = GzEncoder::new(output, Compression::fast());
    out.write_all(b"{\"traceEvents\":[\n")?;
    let mut de = serde_json::Deserializer::from_reader(BufReader::new(GzDecoder::new(input)));
    let count = (&mut de).deserialize_any(Filter(&mut out))?;
    de.end()?;
    if count == 0 {
        return Err(std::io::Error::other("no usable trace events"));
    }
    out.write_all(b"\n]}")?;
    out.finish()?;
    Ok(())
}

#[test]
fn filters_stream_and_rejects_truncation() {
    let mut src = GzEncoder::new(Vec::new(), Compression::fast());
    src.write_all(br#"{"metadata":{"name":"PRIVATE"},"traceEvents":[{"name":"PRIVATE","cat":"blink.user_timing","ph":"I"},{"cat":"devtools.timeline","name":"Paint","ph":"X","tid":7,"args":{"data":{"url":"https://PRIVATE","width":5,"body":"PRIVATE"}}}]}"#).unwrap();
    let data = src.finish().unwrap();
    let mut filtered = Vec::new();
    filter(&data[..], &mut filtered).unwrap();
    let v: Value = serde_json::from_reader(GzDecoder::new(&filtered[..])).unwrap();
    assert_eq!(v["traceEvents"][0]["args"]["data"]["width"], 5);
    assert!(!v.to_string().contains("PRIVATE"));
    assert!(filter(&data[..data.len() - 3], Vec::new()).is_err());
}
