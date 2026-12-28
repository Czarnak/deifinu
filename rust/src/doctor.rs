use crate::{edits, worker};
use serde_json::{Value, json};

/// Local checks only. The optional Openness probe never starts a worker.
pub fn doctor() -> Value {
    let platform = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
    let editor = edits::invoke("describeItemTypeJson", "HmiButton")
        .is_ok_and(|result| result["type"] == "HmiButton");
    let worker = worker::available();
    json!({"checks":[
        {
            "id":"os","title":"Platform","status":"pass","detail":platform,"fix":null
        },
        {
            "id":"editor","title":"Offline editor",
            "status":if editor {"pass"} else {"fail"},
            "detail":if editor {"Built-in item catalogue loaded."} else {"Cannot read the built-in item catalogue."},
            "fix":(!editor).then_some("Rebuild the CLI with the web dependencies installed.")
        },
        {
            "id":"worker","title":"Optional TIA Portal worker",
            "status":if worker {"pass"} else {"warn"},
            "detail":if worker {"Worker files match worker.lock."} else {"Live queries are unavailable. Offline commands do not require the worker."},
            "fix":(!worker).then_some("Use Windows x64 with .NET Framework 4.8 and the matching worker folder beside the executable.")
        }
    ]})
}
