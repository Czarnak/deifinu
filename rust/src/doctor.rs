use crate::edits;
use serde_json::{Value, json};

/// Offline checks only. This candidate does not inspect the Windows worker.
pub fn doctor() -> Value {
    let platform = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
    let editor = edits::catalogue("HmiButton").is_some();
    json!({"checks":[
        {
            "id":"os","title":"Platform","status":"pass","detail":platform,"fix":null
        },
        {
            "id":"editor","title":"Offline editor",
            "status":if editor {"pass"} else {"fail"},
            "detail":if editor {"Built-in item catalogue loaded."} else {"Cannot read the built-in item catalogue."},
            "fix":(!editor).then_some("Rebuild the CLI with the item catalogue.")
        },
        {
            "id":"worker","title":"Optional TIA Portal worker",
            "status":"warn",
            "detail":"Worker checks are unavailable in this offline build.",
            "fix":null
        }
    ]})
}
