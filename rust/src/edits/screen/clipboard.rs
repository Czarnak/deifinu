//! Clipboard and series operations share one reference map per batch of copies.
//! A copied library entry is private to the copies, even on the same screen.
use super::*;
use objects::Item;
use regex::Regex;
use std::sync::LazyLock;

fn fresh(occupied: &mut BTreeSet<String>, base: String) -> Result<String> {
    let mut name = base.clone();
    let mut n = 2;
    while occupied.contains(&normalized(&name)) {
        name = format!("{base}{n}");
        n += 1;
    }
    objects::reserve(occupied, &name, "duplicate_clipboard_item")?;
    Ok(name)
}

fn binding_property<'a>(
    parent: &'a Value,
    kind: &str,
    dynamic: Option<&'a str>,
) -> Result<&'a str> {
    if let Some(value) = parent.get("Indirect")
        && value != false
        && value.as_f64() != Some(0.)
        && !text(value).eq_ignore_ascii_case("false")
        && value != "0"
    {
        return fail(
            "unsupported_series_tag",
            "Duplicate as series cannot retarget indirect tag addressing.",
        );
    }
    let strip = |s: &'a str| s.strip_prefix('.').unwrap_or(s);
    if let Some(key) = parent.get("Property") {
        let s = strip(text(key));
        if !s.trim().is_empty() {
            return Ok(s);
        }
    } else if let Some(key) = dynamic.map(strip)
        && bindings::allowed(kind, key, "tag")
    {
        return Ok(key);
    }
    fail(
        "unsupported_series_tag",
        "Duplicate as series needs an unambiguous supported property for each tag dynamic.",
    )
}

#[derive(Default)]
struct References<'a> {
    clipboard: Option<&'a Value>,
    libraries: BTreeMap<String, String>,
    rules: BTreeMap<&'a str, &'a str>,
    used: BTreeSet<String>,
    reported: BTreeSet<(String, String, String)>,
    preview: Vec<Value>,
    suffix: String,
}

impl References<'_> {
    fn tag(
        &mut self,
        edit: &mut Edit,
        owner: &str,
        property: &str,
        key: &str,
        v: &mut Value,
    ) -> Result<()> {
        let series = self.clipboard.is_none();
        if !name(v) {
            if series && !v.is_null() && v != "" {
                return property_error(
                    "unsupported_series_tag",
                    "Duplicate as series requires a direct captured tag name.",
                    key,
                );
            }
            return Ok(());
        }
        let from = text(v);
        if series {
            let rule = self.rules.get(from).ok_or_else(|| {
                error(
                    "missing_series_tag_rule",
                    format!("Supply an exact series rule for '{from}'."),
                )
            })?;
            self.used.insert(from.to_owned());
            let to = rule.replace("{n}", &self.suffix);
            let row = json!({"item":owner,"from":from,"to":to});
            if !self.preview.contains(&row) {
                self.preview.push(row);
            }
            *v = Value::String(to);
        }
        if self
            .reported
            .insert((owner.to_owned(), text(v).to_owned(), property.to_owned()))
        {
            let mut row = json!({"item":owner,"tag":v});
            if !property.is_empty() {
                row["property"] = json!(property);
            }
            edit.push(if series { "seriesTags" } else { "pastedTags" }, row);
        }
        Ok(())
    }

    fn scalar(&mut self, edit: &mut Edit, key: &str, s: &mut String) -> Result<()> {
        static LOCAL: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?-u:\b)(?:Layers|Items)\.").unwrap());
        if !s.is_empty()
            && matches!(
                key,
                "Screen" | "ContainedType" | "Graphic" | "AlternateGraphic" | "ResourceList"
            )
        {
            return property_error(
                "unsupported_clipboard_reference",
                format!("The {key} asset must be assigned in the destination project."),
                key,
            );
        }
        if LOCAL.is_match(s)
            || key == "Source" && !s.is_empty()
            || s.starts_with("GraphicCollection.")
            || s.starts_with("@Default.")
        {
            return fail(
                "unsupported_clipboard_reference",
                format!("An item refers to a local or unverified asset: {s}."),
            );
        }
        if s.starts_with("VirtualEventModule.") || s.starts_with("VirtualTriggerModule.") {
            return fail(
                "unsupported_clipboard_script",
                "Items with script handlers cannot be pasted.",
            );
        }
        let (kind, entry) = if let Some(entry) = s.strip_prefix("TextLibrary.") {
            (localized::Kind::Text, entry)
        } else if let Some(entry) = s.strip_prefix("FontLibrary.") {
            (localized::Kind::Font, entry)
        } else {
            return Ok(());
        };
        if !valid_name(entry) {
            return fail(
                "invalid_clipboard_library_entry",
                format!("The library reference {s} is invalid."),
            );
        }
        if let Some(replacement) = self.libraries.get(s) {
            *s = replacement.clone();
        } else {
            let replacement = edit
                .localized
                .transfer(edit.input, self.clipboard, kind, entry)?;
            self.libraries.insert(s.clone(), replacement.clone());
            *s = replacement;
        }
        Ok(())
    }

    fn visit(
        &mut self,
        edit: &mut Edit,
        owner: &str,
        kind: &str,
        path: &mut Vec<String>,
        value: &mut Value,
    ) -> Result<()> {
        let dynamic = if let [root, entry] = path.as_slice()
            && root == "Dynamics"
        {
            Some(entry.as_str())
        } else {
            None
        };
        let property = if value["ObjectType"] == "HmiTagDynamic" && self.clipboard.is_none() {
            binding_property(value, kind, dynamic).map(str::to_owned)
        } else {
            Ok(text(&value["Property"]).to_owned())
        };
        match value {
            Value::Object(map) => {
                for (key, v) in map {
                    if path.is_empty() && key == "Items" && kind == "HmiGroup" {
                        if let Some(children) = v.as_object_mut() {
                            for (name, child) in children {
                                let ty = text(&child["ObjectType"]).to_owned();
                                self.visit(edit, name, &ty, path, child)?;
                            }
                        }
                        continue;
                    }
                    match key.to_ascii_lowercase().as_str() {
                        "valueconverter"
                            if !v.is_null() && v != "" && v != false && v.as_f64() != Some(0.) =>
                        {
                            return property_error(
                                "unsupported_clipboard_converter",
                                "This item uses a screen-local value converter. Remove the converter before copying the item, then reassign it on the destination screen.",
                                key,
                            );
                        }
                        "event" | "events" | "eventhandler" | "eventhandlers" | "script"
                        | "scriptfile" | "scriptmodule" | "scriptmodules" | "trigger"
                        | "triggers" => {
                            return fail(
                                "unsupported_clipboard_script",
                                "Items with scripts, event handlers or triggers cannot be pasted.",
                            );
                        }
                        "tag" | "tagname" | "processtag" => {
                            let p = match &property {
                                Ok(s) => s,
                                Err(_) if !name(v) => "",
                                Err(e) => return fail("unsupported_series_tag", e.to_string()),
                            };
                            self.tag(edit, owner, p, key, v)?;
                            if self.clipboard.is_none() {
                                continue;
                            }
                        }
                        _ => {}
                    }
                    if key == "ObjectType"
                        && (text(v).starts_with("HmiScript") || text(v).starts_with("HmiEvent"))
                    {
                        return fail(
                            "unsupported_clipboard_script",
                            "Items with scripts, event handlers or triggers cannot be pasted.",
                        );
                    }
                    path.push(key.clone());
                    self.visit(edit, owner, kind, path, v)?;
                    path.pop();
                }
            }
            Value::Array(values) => {
                path.push(String::new());
                for v in values {
                    self.visit(edit, owner, kind, path, v)?;
                }
                path.pop();
            }
            Value::String(s) => {
                self.scalar(edit, path.last().map(String::as_str).unwrap_or_default(), s)?
            }
            _ => {}
        }
        Ok(())
    }

    fn copy(
        &mut self,
        edit: &mut Edit,
        source: &Value,
        name: &str,
        children: &[String],
    ) -> Result<Value> {
        let mut copy = source.clone();
        let kind = text(&source["ObjectType"]);
        if kind == "HmiGroup"
            && let Some(map) = copy.get_mut("Items").and_then(Value::as_object_mut)
        {
            for ((_, item), new) in std::mem::take(map).into_iter().zip(children) {
                map.insert(new.clone(), item);
            }
        }
        self.visit(edit, name, kind, &mut vec![], &mut copy)?;
        Ok(copy)
    }
}

fn children(source: &Value) -> impl Iterator<Item = &String> {
    entries(&source["Items"])
        .filter(|_| source["ObjectType"] == "HmiGroup")
        .map(|(key, _)| key)
}
fn charge(bytes: &mut usize, name: &str, copy: &Value) -> Result<()> {
    *bytes += name.len() + yaml::dump(copy).len();
    if *bytes > MAX_SOURCE {
        return fail(
            "series_source_too_large",
            "The copies would exceed the 32 MiB VCI screen file limit.",
        );
    }
    Ok(())
}

impl Edit<'_> {
    pub(super) fn paste(&mut self, screen: &mut Value, items: &[Item], op: &Value) -> Result<()> {
        let layer = self.layer_mut(screen, text(&op["layer"]))?;
        let clip = &op["clipboard"];
        let doc = yaml::parse(text(&clip["source"]))
            .map_err(|e| error("invalid_clipboard_screen", e.to_string()))?;
        let src = &doc["Screens"][text(&clip["screen"])];
        let invalid = || {
            error(
                "invalid_clipboard_screen",
                "The clipboard does not contain the named source screen.",
            )
        };
        if src["ObjectType"] != "HmiScreen" || !src["Layers"].is_object() {
            return Err(invalid());
        }
        let skipped =
            objects::structural_layers(text(&clip["source"]), &doc, text(&clip["screen"]))?
                .ok_or_else(invalid)?;
        let candidates = objects::index(src, &skipped)?;
        let mut occupied = items.iter().map(|i| normalized(&i.name)).collect();
        let mut seen = BTreeSet::new();
        let mut refs = References {
            clipboard: Some(clip),
            ..Default::default()
        };
        let mut bytes = text(&self.input["source"]).len();
        for row in array(&clip["items"]) {
            let located = objects::find(&candidates, row)?;
            if !seen.insert((&located.layer, &located.name)) {
                return fail("duplicate_clipboard_item", "Select an item only once.");
            }
            if located.grouped() {
                return fail(
                    "grouped_clipboard_item",
                    "Copy the group or ungroup the item before copying it.",
                );
            }
            let source = located.get(src);
            let name = fresh(&mut occupied, format!("{}_Copy", located.name))?;
            let names = children(source)
                .map(|child| fresh(&mut occupied, format!("{name}_{child}")))
                .collect::<Result<Vec<_>>>()?;
            let copy = refs.copy(self, source, &name, &names)?;
            charge(&mut bytes, &name, &copy)?;
            objects::append(layer, &name, copy)?;
        }
        Ok(())
    }
    pub(super) fn series(
        &mut self,
        screen: &mut Value,
        items: &[Item],
        target: &Item,
        op: &Value,
    ) -> Result<()> {
        if target.grouped() {
            return fail(
                "grouped_series_item",
                "Duplicate the whole group or choose a top-level screen item.",
            );
        }
        let mut refs = References::default();
        for rule in array(&op["tagRules"]) {
            if refs
                .rules
                .insert(text(&rule["from"]), text(&rule["pattern"]))
                .is_some()
            {
                return fail(
                    "duplicate_series_tag_rule",
                    "Supply exactly one rule for each source tag.",
                );
            }
        }
        let source = target.get(screen);
        let mut occupied: BTreeSet<_> = items.iter().map(|i| normalized(&i.name)).collect();
        let mut names_left = MAX_SOURCE.saturating_sub(text(&self.input["source"]).len());
        let mut reserve = |s: String| -> Result<String> {
            names_left = names_left.checked_sub(s.len()).ok_or_else(|| {
                error(
                    "series_source_too_large",
                    "The generated series would exceed the 32 MiB VCI screen file limit.",
                )
            })?;
            objects::reserve(&mut occupied, &s, "duplicate_series_item")?;
            Ok(s)
        };
        let number = |key: &str| op[key].as_f64().unwrap() as i64;
        let width = number("padding") as usize;
        let mut bytes = text(&self.input["source"]).len();
        // Validate the full range before changing coordinates or companion libraries.
        let mut plan = vec![];
        for step in 1..=number("count") {
            let index = number("start") + step - 1;
            let suffix = format!("{index:0width$}");
            let name = reserve(text(&op["namePattern"]).replace("{n}", &suffix))?;
            let names = children(source)
                .map(|child| reserve(format!("{name}_{child}")))
                .collect::<Result<Vec<_>>>()?;
            let offset = |key| {
                i32::try_from(number(key) * step).map_err(|_| {
                    error(
                        "series_position_out_of_range",
                        format!("The displacement for '{name}' is outside the supported range."),
                    )
                })
            };
            let (dx, dy) = (offset("dx")?, offset("dy")?);
            plan.push((index, suffix, name, names, dx, dy));
        }
        let mut copies = Object::new();
        for (index, suffix, name, names, dx, dy) in plan {
            refs.suffix = suffix;
            let mut copy = refs.copy(self, source, &name, &names)?;
            if dx != 0 || dy != 0 {
                geometry::apply(&mut copy, &json!({"op":"moveItemBy","dx":dx,"dy":dy}))?;
            }
            charge(&mut bytes, &name, &copy)?;
            let mut row = json!({"index":index,"name":name,"dx":dx,"dy":dy,"tags":std::mem::take(&mut refs.preview)});
            if !names.is_empty() {
                row["children"] = json!(names);
            }
            self.push("seriesPreview", row);
            copies.insert(name, copy);
        }
        if let Some(unused) = array(&op["tagRules"])
            .iter()
            .map(|r| text(&r["from"]))
            .find(|k| !refs.used.contains(*k))
        {
            return fail(
                "unused_series_tag_rule",
                format!("The selected item has no binding named '{unused}'."),
            );
        }
        let siblings = target.siblings(screen);
        for (key, value) in std::mem::take(siblings) {
            let insert = key == target.name;
            siblings.insert(key, value);
            if insert {
                siblings.extend(std::mem::take(&mut copies));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SOURCE: &str = "Screens:
  Demo:
    ObjectType: HmiScreen
    Layers:
      Main:
        ObjectType: HmiLayerPart
        Items:
          Motor:
            ObjectType: HmiGroup
            Left: 8
            Items:
              Lamp:
                ObjectType: HmiRectangle
                Left: 2
                Dynamics:
                  Visible:
                    ObjectType: HmiTagDynamic
                    Tag: Running
          Motor_Copy:
            ObjectType: HmiRectangle
";
    fn apply(op: Value) -> Value {
        super::super::edit(&json!({"source":SOURCE,"batch":{"screen":"Demo","operations":[op]}}))
            .unwrap()
    }
    fn series() -> Value {
        json!({"op":"duplicateSeries","item":"Motor","count":2,"start":5,"padding":2,
          "dx":10,"dy":-1,"namePattern":"Pump{n}","tagRules":[{"from":"Running","pattern":"Active{n}"}]})
    }

    #[test]
    fn copies_groups_in_order_and_rewrites_child_bindings() {
        let result = apply(series());
        assert_eq!(result["diagnostics"], json!([]));
        assert_eq!(
            result["seriesTags"][1],
            json!({"item":"Pump06_Lamp","property":"Visible","tag":"Active06"})
        );
        assert_eq!(
            result["seriesPreview"][0],
            json!({"name":"Pump05","index":5,"dx":10,"dy":-1,"children":["Pump05_Lamp"],
          "tags":[{"item":"Pump05_Lamp","from":"Running","to":"Active05"}]})
        );
        let doc = yaml::parse(text(&result["source"])).unwrap();
        let items = &doc["Screens"]["Demo"]["Layers"]["Main"]["Items"];
        assert_eq!(
            entries(items).map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            ["Motor", "Pump05", "Pump06", "Motor_Copy"]
        );
        assert_eq!(items["Pump06"]["Left"], 28);
        assert_eq!(items["Pump06"]["Items"]["Pump06_Lamp"]["Left"], 2);
        assert_eq!(
            items["Motor"]["Items"]["Lamp"]["Dynamics"]["Visible"]["Tag"],
            "Running"
        );
    }

    #[test]
    fn displacements_and_tag_rules_are_checked_before_returning_copies() {
        for (key, value, code) in [
            ("tagRules", json!([]), "missing_series_tag_rule"),
            (
                "tagRules",
                json!([{"from":"Running","pattern":"A{n}"},{"from":"Absent","pattern":"B{n}"}]),
                "unused_series_tag_rule",
            ),
            ("dx", json!(i32::MAX), "series_position_out_of_range"),
        ] {
            let mut op = series();
            op[key] = value;
            let result = apply(op);
            assert_eq!(result["source"], SOURCE);
            assert_eq!(result["diagnostics"][0]["code"], code);
            assert!(result.get("seriesPreview").is_none());
        }
    }

    #[test]
    fn paste_reserves_names_and_rejects_local_assets() {
        let mut op = json!({"op":"pasteItems","layer":"Main","clipboard":{"screen":"Demo","source":SOURCE,
            "items":[{"layer":"Main","item":"Motor"}]}});
        let result = apply(op.clone());
        assert_eq!(
            result["pastedTags"],
            json!([{"item":"Motor_Copy2_Lamp","tag":"Running"}])
        );
        op["clipboard"]["source"] =
            json!(SOURCE.replace("Left: 2", "Graphic: GraphicCollection.Image"));
        let failed = apply(op);
        assert_eq!(
            failed["diagnostics"][0]["code"],
            "unsupported_clipboard_reference"
        );
        assert_eq!(failed["source"], SOURCE);
    }
}
