use serde::{Deserialize, Serialize};
use serde_json::Value;

// Only the fields defined here can cross from BBDK's shared memory into the
// monitor. A bad or older extension must never invalidate a usable transcript.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    v: u8,
    pub pid: u32,
    model: Model,
    device: Device,
    compute: Compute,
    fallback: Option<Fallback>,
    ready_at: u64,
    load_ms: u32,
    history: Vec<Take>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Model {
    Small,
    #[serde(rename = "large-v3-turbo")]
    LargeV3Turbo,
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Device {
    Cuda,
    Cpu,
    Unknown,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Compute {
    Float16,
    Int8,
    Unknown,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Fallback {
    NoDevice,
    CudaInit,
    Runtime,
    OutOfMemory,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Take {
    at: u64,
    phase: Outcome,
    audio_ms: Option<u32>,
    wait_ms: Option<u32>,
    final_ms: Option<u32>,
    delivery_ms: Option<u32>,
    total_ms: Option<u32>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Sent,
    Draft,
    Unconfirmed,
    Empty,
    Error,
    Cancelled,
}

impl Metrics {
    pub fn read(value: &Value) -> Option<Self> {
        if value["history"].as_array()?.len() > 20 {
            return None;
        }
        let metrics = Self::deserialize(value).ok()?;
        (metrics.v == 1 && metrics.pid != 0).then_some(metrics)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn monitor_only_receives_bounded_timing_and_device_fields() {
        let mut input = json!({
            "v":1, "pid":123, "device":"cpu", "compute":"int8", "model":"small",
            "fallback":"no_device", "readyAt":1798306356000_u64, "loadMs":2000,
            "exception":"private", "history":[{"at":1798306358000_u64,
            "phase":"draft", "text":"private", "waitMs":0, "totalMs":600}]
        });
        let output = serde_json::to_value(Metrics::read(&input).unwrap()).unwrap();
        assert_eq!(output["history"][0]["waitMs"], 0);
        assert_eq!(output["history"][0]["deliveryMs"], Value::Null);
        assert_eq!(output["fallback"], "no_device");
        assert!(!output.to_string().contains("private"));
        input["model"] = json!("large-v3-turbo");
        let turbo = serde_json::to_value(Metrics::read(&input).unwrap()).unwrap();
        assert_eq!(turbo["model"], "large-v3-turbo");
        input["model"] = json!("/private/future-model");
        let future = serde_json::to_value(Metrics::read(&input).unwrap()).unwrap();
        assert_eq!(future["model"], "unknown");
        assert_eq!(future["device"], "cpu");
        assert!(!future.to_string().contains("private"));
        for (field, bad) in [
            ("v", json!(2)),
            ("pid", json!(0)),
            ("device", json!("untrusted")),
            ("fallback", json!("raw stack trace")),
            ("loadMs", json!(-1)),
            ("history", json!(vec![input["history"][0].clone(); 21])),
        ] {
            let old = input[field].take();
            input[field] = bad;
            assert!(Metrics::read(&input).is_none(), "{field}");
            input[field] = old;
        }
        assert!(Metrics::read(&Value::Null).is_none());
    }
}
