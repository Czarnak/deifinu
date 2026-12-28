//! Run only the trusted, bundled editor. No filesystem, network or host
//! functions are installed in the JavaScript context.
use anyhow::{Result, anyhow};
use rquickjs::{Context, Function, Object, Runtime};
use serde_json::Value;
use std::time::{Duration, Instant};

pub fn invoke(method: &str, input: &str) -> Result<Value> {
    let runtime = Runtime::new()?;
    runtime.set_memory_limit(256 * 1024 * 1024);
    runtime.set_max_stack_size(1024 * 1024);
    let deadline = Instant::now() + Duration::from_secs(10);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() > deadline)));
    let context = Context::full(&runtime)?;
    let output: String = context.with(|ctx| -> Result<_> {
        let call = || -> rquickjs::Result<String> {
            ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/editor-cli.js")))?;
            let bridge: Object = ctx.globals().get("DeifinuEditor")?;
            let entry: Function = bridge.get(method)?;
            entry.call((input,))
        };
        call().map_err(|error| anyhow!("Editor {method} failed: {error} {:?}", ctx.catch()))
    })?;
    Ok(serde_json::from_str(&output)?)
}

#[test]
fn shared_catalogue() {
    let value = invoke("describeItemTypeJson", "HmiButton").unwrap();
    assert_eq!(value["type"], "HmiButton");
    assert_eq!(
        invoke("describeItemTypeJson", "Unknown").unwrap(),
        Value::Null
    );
}
