//! Preserve source as data. A handler reference is accepted only if its
//! complete identity resolves to one function in this very capture.
use super::*;

fn source<'a>(r: &mut Reader<'a>) -> Result<(&'a str, String)> {
    let name = r.text()?;
    ensure!(r.byte()? == 1, "Unsupported compiled script language.");
    Ok((name, r.text()?.replace("\r\n", "\n").replace('\r', "\n")))
}

impl Capture<'_, '_> {
    pub(super) fn scripts(
        &mut self,
        entries: &[Record<'_>],
        elements: &mut HashMap<u32, Value>,
        definition: &mut Value,
    ) -> Result<()> {
        let mut code = HashMap::new();
        let mut modules = Vec::new();
        let mut ids = HashSet::new();
        if entries.iter().any(|e| e.kind == 277) {
            let mut r = catalog::unique(entries, 277, 0x01000010)?.payload();
            for _ in 0..r.count(65536, 15)? {
                self.reserve(768)?;
                let id = r.word()?;
                ensure!(ids.insert(id), "Duplicate compiled script module.");
                let (name, global) = source(&mut r)?;
                let mut module = json!({"objectID":id,"name":name,"scriptType":"JavaScript","globalSection":global});
                let mut functions = Vec::new();
                for _ in 0..r.count(65536, 11)? {
                    self.reserve(768)?;
                    let function = r.word()?;
                    let (name, script) = source(&mut r)?;
                    ensure!(r.word()? == 0, "Unsupported compiled function extension.");
                    functions.push(json!({"elementID":function,"functionName":name,"scriptType":"JavaScript","code":script}));
                    ensure!(
                        code.insert((id, function), script).is_none(),
                        "Duplicate compiled function."
                    );
                }
                ensure!(r.word()? == 0, "Unsupported compiled module extension.");
                if functions.len() == 1 {
                    module["scripts"] = functions.remove(0)
                } else if !functions.is_empty() {
                    module["scripts"] = Value::Array(functions)
                }
                modules.push(module);
            }
            r.end()?;
        }
        definition["scriptModules"] = Value::Array(modules);
        if entries.iter().any(|e| e.kind == 276) {
            let mut r = catalog::unique(entries, 276, 0x03000010)?.payload();
            let mut seen = HashSet::new();
            for _ in 0..r.count(65536, 28)? {
                let target = r.word()?;
                let item = elements
                    .get_mut(&target)
                    .context("Event target does not exist.")?;
                let property = names::property(r.word()?)?;
                ensure!(r.byte()? == 0, "Unsupported compiled event flags.");
                let event = match r.word()? {
                    0 => "Unknown",
                    1003 => "Tapped",
                    1008 => "Down",
                    1010 => "Up",
                    _ => bail!("Unsupported compiled event ID."),
                };
                let name = r.text()?;
                ensure!(
                    seen.insert((target, property, event, name)),
                    "Duplicate compiled event."
                );
                ensure!(
                    r.byte()? == 1 && r.byte()? == 7 && r.word()? == u32::MAX,
                    "Unsupported compiled event handler."
                );
                let (module, function) = (r.word()?, r.word()?);
                let body = code
                    .get(&(module, function))
                    .context("Unresolved compiled event handler.")?;
                self.reserve(1536 + body.len())?;
                if item["events"].is_null() {
                    item["events"] = json!([]);
                }
                item["events"].as_array_mut().unwrap().push(json!({
                    "propertyId":property,"flags":0,"eventId":event,"eventName":(!name.is_empty()).then_some(name),
                    "eventType":"Script","eventHandler":{"flags":7,"systemId":u32::MAX,"objectId":module,"elementId":function},
                    "script":body
                }));
            }
            r.end()?;
        }
        Ok(())
    }
}
