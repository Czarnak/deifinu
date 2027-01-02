use super::*;

/// Match bundle::Document's exact graphic key and diagnostic rules. No path
/// lookups: an ID must survive both name and numeric identity checks.
pub(super) fn graphic_keys(graphics: &Value) -> HashMap<u32, Value> {
    let mut keys = HashMap::new();
    let mut ids = HashSet::new();
    let mut duplicates = HashSet::new();
    for item in graphics["graphics"].as_array().into_iter().flatten() {
        let Some(id) = item["id"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
            continue;
        };
        if !ids.insert(id) {
            duplicates.insert(id);
        }
        let key = item["name"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("graphic-{id}"));
        keys.entry(key)
            .and_modify(|candidate| *candidate = None)
            .or_insert(Some((id, item["name"].is_null())));
    }
    for issue in graphics["diagnostics"].as_array().into_iter().flatten() {
        let Some(name) = issue["name"].as_str() else {
            continue;
        };
        let Some(Some((id, unnamed))) = keys.get(name) else {
            continue;
        };
        let blocked = match issue["code"].as_str() {
            Some("graphic-name-conflict") => {
                *unnamed || issue["id"].is_null() || issue["id"] == *id
            }
            Some(
                "invalid-graphic"
                | "unsupported-graphic"
                | "unsupported-image-locale"
                | "graphic-reference-unreadable",
            ) => !issue["id"].is_null(),
            _ => false,
        };
        if blocked {
            keys.remove(name);
        }
    }
    keys.into_iter()
        .filter_map(|(name, item)| {
            let (id, _) = item?;
            (!name.is_empty() && !duplicates.contains(&id)).then_some((id, Value::String(name)))
        })
        .collect()
}

pub(super) enum Resources<'a> {
    Text(&'a Texts),
    Graphic(&'a HashMap<u32, Value>),
}

impl Resources<'_> {
    fn get(&self, identity: &identity::Identity, owner: u32, id: u32) -> Option<&Value> {
        match self {
            Self::Text(texts) => texts.for_list(owner, id),
            Self::Graphic(images) if identity.collection == Some(owner) => images.get(&id),
            _ => None,
        }
    }
}

fn reserved(name: &str) -> bool {
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if let Some(tail) = name.strip_prefix("list-") {
        return tail.split('-').count() <= 2 && tail.split('-').all(numeric);
    }
    numeric(name)
        || name
            .get(..9)
            .is_some_and(|s| s.eq_ignore_ascii_case("@Default."))
}

pub(super) fn attach(
    library: Library,
    identity: &identity::Identity,
    resources: Resources<'_>,
    result: &mut Value,
    remaining: &mut usize,
    start: Instant,
    warnings: &mut Vec<ListWarning>,
) -> Result<()> {
    let (field, blocked, kind) = match resources {
        Resources::Text(_) => ("textLists", "blockedTextIds", "text"),
        Resources::Graphic(_) => ("graphicLists", "blockedGraphicIds", "graphic"),
    };
    let name = |(collection, id): Key| {
        identity
            .elements
            .get(&collection)?
            .get(&id)
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
    };
    let mut names = HashMap::new();
    let mut ids = BTreeMap::new();
    for &key in library.records.keys() {
        if let Some(key_name) = name(key) {
            *names.entry(key_name).or_insert(0) += 1;
        }
        *ids.entry(key.1).or_insert(0) += 1;
    }
    let blocked_ids: Vec<_> = ids
        .iter()
        .filter_map(|(&id, &n)| (library.unverified || n > 1).then_some(id))
        .collect();
    if !blocked_ids.is_empty() {
        result[blocked] = json!(blocked_ids);
    }
    if library.unverified {
        let count = library.invalid_collections;
        warnings.push(ListWarning::resource(if count > 0 {
            format!("Skipped {count} unreadable {kind} list collections. Only qualified IDs are available.")
        } else {
            format!("Some compiled {kind} list IDs could not be verified. Only qualified IDs are available.")
        }));
    }
    let mut unavailable = 0;
    let mut ambiguous = 0;
    let mut definitions = BTreeMap::new();
    for (key @ (owner, id), list) in library.records {
        check(start)?;
        let Some(list) = list else {
            unavailable += 1;
            continue;
        };
        let resource = |element| resources.get(identity, list.resources, element);
        // Keep the entire list unavailable if any selection or default fails.
        if list
            .slots
            .iter()
            .any(|(element, _)| resource(*element).is_none())
        {
            match resources {
                Resources::Graphic(_) if identity.collection != Some(list.resources) => {
                    warnings.push(ListWarning {
                        code: "list-image-collection",
                        message:
                            "An RDF list references a graphic collection outside the Saved device."
                                .into(),
                    });
                }
                Resources::Graphic(_) => {
                    warnings.push(ListWarning {
                        code: "list-resource-unavailable",
                        message: format!(
                            "Compiled list {owner}:{id} has an unavailable entry or default."
                        ),
                    });
                }
                Resources::Text(_) => unavailable += 1,
            }
            continue;
        }
        let mut alias = if library.unverified || ids[&id] > 1 {
            format!("list-{owner}-{id}")
        } else {
            format!("list-{id}")
        };
        if !library.unverified
            && let Some(n) = name(key)
        {
            if names[n] == 1 && (!reserved(n) || n == alias) {
                alias = n.to_owned();
            } else {
                ambiguous += 1;
            }
        }
        *remaining = remaining
            .checked_sub(alias.len() + 48)
            .context("Compiled lists exceed the expansion limit.")?;
        let mut definition = json!({"id":id,"objectId":owner,"mode":list.mode,"entries":[]});
        for (element, selection) in list.slots {
            check(start)?;
            let value = resource(element).context("Unresolved RDF list resource.")?;
            // A short binary reference can expand to a large translated map.
            // Charge for every copy before cloning, including locale keys.
            let cost = match value {
                Value::String(s) => s.len(),
                Value::Object(map) => map
                    .iter()
                    .map(|(k, v)| 32 + k.len() + v.as_str().unwrap_or_default().len())
                    .sum(),
                _ => bail!("Unexpected compiled list resource."),
            };
            *remaining = remaining
                .checked_sub(cost + 32)
                .context("Compiled lists exceed the expansion limit.")?;
            let mut slot = match selection {
                Selection::Value(value) => json!({"value":value}),
                Selection::Range(from, to) => json!({"from":from,"to":to}),
                Selection::Default => json!({}),
            };
            slot[kind] = value.clone();
            if matches!(selection, Selection::Default) {
                definition["default"] = slot;
            } else {
                definition["entries"].as_array_mut().unwrap().push(slot);
            }
        }
        ensure!(
            definitions.insert(alias, definition).is_none(),
            "Compiled list alias collision."
        );
    }
    if unavailable > 0 {
        warnings.push(ListWarning::resource(format!("Skipped {unavailable} compiled {kind} lists with duplicate IDs, unsupported records or unavailable resources.")));
    }
    if ambiguous > 0 {
        warnings.push(ListWarning::resource(format!(
            "Used numeric keys for {ambiguous} compiled {kind} lists with ambiguous names."
        )));
    }
    result[field] = Value::Object(definitions.into_iter().collect());
    Ok(())
}
