//! A record is a view over the exact, device-scoped leaf capabilities. The
//! worker receives a bounded graph of child names. It cannot grant itself new
//! leaves by inventing a path, nor can a record become a write capability.
use super::*;
use deifinu::bundle::tags::{Inventory, Tag};

const MAX_DEPTH: usize = 12;
const MAX_NODES: usize = 256;
const GRAPH_BYTES: usize = 1024 * 1024;

#[derive(Default)]
pub(in crate::scripts) struct Records {
    children: BTreeMap<String, BTreeMap<String, String>>,
    parents: BTreeMap<String, String>,
}

#[derive(Default)]
pub(in crate::scripts) struct TagScope {
    pub types: BTreeMap<String, String>,
    pub ready: BTreeSet<String>,
    pub records: Records,
}

impl TagScope {
    pub fn read(doc: &Document, screen: &Value) -> Result<Self> {
        let mut result = Self::default();
        let Some(owner) = device(text(&screen["sourcePath"]), "screens") else {
            return Ok(result);
        };
        let inventory = Inventory::read(doc, None);
        ensure!(
            !inventory.limited,
            "Script tag inventory exceeds the simulator limit"
        );
        // Preserve the existing cross-device collision guard, including a
        // scalar with exactly the same path as a nested member.
        let mut seen = BTreeSet::new();
        let mut duplicates = BTreeSet::new();
        fn visit(tag: &Tag, seen: &mut BTreeSet<String>, duplicates: &mut BTreeSet<String>) {
            let folded = tag.path.to_lowercase();
            if !seen.insert(folded.clone()) {
                duplicates.insert(folded);
            }
            for child in &tag.children {
                visit(child, seen, duplicates);
            }
        }
        for table in &inventory.tables {
            for tag in &table.tags {
                visit(tag, &mut seen, &mut duplicates);
            }
        }
        let mut budget = GRAPH_BYTES;
        for table in &inventory.tables {
            if device(&table.source, "hmi tags").as_deref() != Some(&owner) {
                continue;
            }
            for tag in &table.tags {
                if !tag.name.contains(['.', '[', ']']) {
                    result.include(tag, &inventory, &duplicates, 0, &mut budget)?;
                }
            }
        }
        Ok(result)
    }

    /// The count includes the current node. A missing child prevents a
    /// partial parent snapshot without hiding unrelated authorized leaves.
    fn include(
        &mut self,
        tag: &Tag,
        inventory: &Inventory,
        duplicates: &BTreeSet<String>,
        depth: usize,
        budget: &mut usize,
    ) -> Result<Option<usize>> {
        let path = &tag.path;
        if depth > MAX_DEPTH
            || !tag.writable
            || path.len() > 1024
            || tag.name.trim().is_empty()
            || tag.name.chars().any(char::is_control)
            || inventory.unsupported.contains(path)
            || duplicates.contains(&path.to_lowercase())
        {
            return Ok(None);
        }
        if tag.children.is_empty() {
            self.types.insert(path.clone(), tag.kind.clone());
            if inventory.configured.contains(path) {
                self.ready.insert(path.clone());
            }
            return Ok(Some(1));
        }
        let array = tag.kind.to_ascii_lowercase().ends_with("array");
        let mut size = 1;
        let mut complete = true;
        for child in &tag.children {
            if (array
                && !child
                    .path
                    .strip_prefix(path)
                    .is_some_and(|p| p.starts_with('[')))
                || (!array && child.name.contains(['.', '[', ']']))
            {
                complete = false;
                continue;
            }
            if let Some(nodes) = self.include(child, inventory, duplicates, depth + 1, budget)? {
                size += nodes;
            } else {
                complete = false;
            }
        }
        if !complete || (!array && size > MAX_NODES) {
            return Ok(None);
        }
        let mut fields = BTreeMap::new();
        for child in &tag.children {
            *budget = budget
                .checked_sub(child.path.len() * 2 + path.len() + child.name.len() + 192)
                .context("Structured tag index exceeds 1 MiB")?;
            self.records
                .parents
                .insert(child.path.clone(), path.clone());
            if !array {
                fields.insert(child.name.clone(), child.path.clone());
            }
        }
        // Array elements have ordinary capabilities. Whole array reads and
        // writes are unsupported, even when every scalar element is known.
        if array {
            return Ok(None);
        }
        if inventory.configured.contains(path) {
            self.ready.insert(path.clone());
        }
        self.records.children.insert(path.clone(), fields);
        Ok(Some(size))
    }
}

impl Records {
    pub fn contains(&self, name: &str) -> bool {
        self.children.contains_key(name)
    }

    /// During a suspended popup invocation the store keeps only leaves.
    /// Compare just the members represented by this subscribed record.
    pub fn changed(&self, name: &str, before: &Values, after: &Values) -> bool {
        if let Some(fields) = self.children.get(name) {
            fields
                .values()
                .any(|child| self.changed(child, before, after))
        } else {
            before.get(name) != after.get(name)
        }
    }

    pub fn parent(&self, name: &str) -> Option<&str> {
        self.parents.get(name).map(String::as_str)
    }

    pub fn expose(&self, call: &mut Call) {
        // Faceplates only receive their explicit scalar interface aliases.
        if call.faceplate {
            return;
        }
        // Reverse lexical order visits all members before their parent. A
        // missing or uncoercible scalar makes the record unavailable.
        for (path, children) in self.children.iter().rev() {
            if children
                .values()
                .all(|member| call.tags.contains_key(member))
            {
                call.records.insert(path.clone(), children.clone());
                // A read marker for pending snapshot and trigger validation.
                // The worker materializes a fresh record on each read.
                call.tags.insert(path.clone(), Value::Null);
            }
        }
    }
}

#[cfg(test)]
mod tests;
