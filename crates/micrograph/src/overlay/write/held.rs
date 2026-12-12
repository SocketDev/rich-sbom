use std::sync::Arc;

use crate::overlay::chunks::{MAX_VALUE_DEPTH, deeper};
use crate::overlay::error::{Read, refused};
use crate::overlay::json::{Id, Pool};
use crate::overlay::owners::Owners;
use crate::overlay::registry::{Declaration, Registry};
use crate::overlay::subject_graph::Graph;
use crate::overlay::trees::{TreeMeter, Trees};
use crate::overlay::write::laid_out::{ByKind, Subjects, add_by_kind, layouts_of};
use crate::overlay::write::texts::Texts;
use crate::overlay::write::write_overlays;
use crate::store::Store;
use crate::util::i_json::i_json_text;
use crate::util::seeded::HashMap;
use crate::work::{Done, Fail, error};

// Each subject's values by its path of nodes; a single-valued overlay's
// subject holds one, a repeatable overlay's each value it was given.
type Values = HashMap<Vec<i32>, Vec<Id>>;

/// Overlay values set on a store's subjects.
pub struct Held {
    owners: Owners,
    values: Pool,
    overlays: HashMap<String, Values>,
    // The store's roll-backs when the last value was set, and one past the
    // highest node the values name: nodes a later roll-back may not drop.
    cuts: usize,
    named: usize,
}

// An overlay's subjects by their path of positions in the document written.
struct Positioned {
    key: String,
    subject: String,
    held: usize,
    values: HashMap<Vec<i32>, Id>,
    matched: usize,
}

impl Subjects for &mut Positioned {
    fn value(&mut self, path: &[i32]) -> Option<Id> {
        let found = self.values.get(path).copied();
        self.matched += usize::from(found.is_some());
        found
    }
}

impl Held {
    pub fn new(registry: &Registry, built_ins: impl Into<Arc<Registry>>) -> Result<Held, String> {
        Ok(Held {
            owners: Owners::of(registry, built_ins)?,
            values: Pool::default(),
            overlays: HashMap::default(),
            cuts: 0,
            named: 0,
        })
    }

    fn intact(&self, store: &Store) -> Done<()> {
        if !store.intact(self.cuts, self.named) {
            return error("The store rolled back nodes overlay values name");
        }
        Ok(())
    }

    /// `GraphOverlays.set`: a value of the overlay `key` for the subject
    /// `path` names. Refuses one its type refuses or nesting too deep, and a
    /// second for one subject of a single-valued overlay (O3), and any once
    /// the store has rolled back nodes values name.
    pub fn set(&mut self, store: &Store, key: &str, path: &[i32], value: &str) -> Read<()> {
        self.intact(store)?;
        self.cuts = store.cuts();
        let Some(Declaration::Overlay {
            subject,
            repeatable,
            value: type_,
            ..
        }) = self.owners.spec(key)
        else {
            return Ok(error(format!("No overlay {key}"))?);
        };
        let name = self.owners.written(key);
        let spec = store.spec();
        let Some(kinds) = spec.subject(subject).map(|subject| &subject.kinds) else {
            return Ok(error(format!("No subject kind {subject}"))?);
        };
        if path.len() != kinds.len() {
            return Ok(error(format!(
                "Overlay {name} names a subject by {} nodes",
                path.len()
            ))?);
        }
        for (&node, kind) in path.iter().zip(kinds) {
            let named = usize::try_from(node).is_ok_and(|at| at < store.size())
                && spec.kinds[store.records().kind_of(node) as usize].name == *kind;
            if !named {
                return Ok(error(format!("Overlay {name} names {node} as a {kind}"))?);
            }
        }
        if let Err(problem) = i_json_text(value.as_bytes()) {
            return Err(Fail::Text(format!("Overlay {name} value text: {problem}")).into());
        }
        let value = self.values.parse(value)?.map_err(|problem| {
            Fail::Text(format!("Overlay {name} value text: is no JSON: {problem}"))
        })?;
        if self.values.depth(value) > MAX_VALUE_DEPTH as usize - usize::from(*repeatable) {
            return deeper(&name);
        }
        if !type_.accepts(&self.values, value) {
            let detail = format!("refuses the value {}", self.values.canonical(value));
            return refused("O3", name, detail);
        }
        let held = self
            .overlays
            .entry(key.to_string())
            .or_default()
            .entry(path.to_vec())
            .or_default();
        match held.first() {
            Some(&one) if !repeatable && one != value => {
                refused("O3", name, format!("has two values for one {subject}"))?
            }
            Some(_) if !repeatable => {}
            _ if !held.contains(&value) => held.push(value),
            _ => {}
        }
        let highest = path.iter().map(|&node| node as usize + 1).max();
        self.named = self.named.max(highest.unwrap_or(0));
        Ok(())
    }

    /// The store's micrograph with the values held (§8). Refuses values of
    /// subjects the document has no path for, or once the store has rolled
    /// back nodes values name.
    pub fn document(&mut self, store: &mut Store) -> Read<String> {
        self.intact(store)?;
        let numbering = store.numbering(store.size())?;
        let records = store.prefix(store.size())?.numbered_records(&numbering)?;
        let spec = store.shared_spec().clone();
        let graph = Graph::new(&spec, records);
        let mut trees = Trees::new(spec.clone(), graph, TreeMeter::new(f64::INFINITY));
        let mut texts = Texts::default();
        let mut positioned = Vec::new();
        let mut held_values = Vec::new();
        for owner in self.owners.all() {
            let Declaration::Overlay {
                subject,
                repeatable,
                written: true,
                ..
            } = &owner.spec
            else {
                continue;
            };
            let Some(held) = self.overlays.get(&owner.key) else {
                continue;
            };
            let mut values = HashMap::default();
            for (path, held) in held {
                let Some(positions) = path
                    .iter()
                    .map(|&node| Some(numbering.position(node)? as i32))
                    .collect::<Option<Vec<i32>>>()
                else {
                    continue;
                };
                let value = match held.as_slice() {
                    [one] if !repeatable => *one,
                    _ => {
                        let mut sorted = held.clone();
                        texts.sort(&self.values, &mut sorted);
                        self.values.array(&sorted)?
                    }
                };
                values.insert(positions, value);
            }
            held_values.push((owner.key.clone(), values.values().copied().collect()));
            positioned.push(Positioned {
                key: owner.key.clone(),
                subject: subject.clone(),
                held: held.len(),
                values,
                matched: 0,
            });
        }
        let owners = &self.owners;
        let written = write_overlays(&spec, owners, &mut self.values, held_values, |lay| {
            let mut kinds = ByKind::new();
            for overlay in positioned.iter_mut() {
                let (subject, key) = (overlay.subject.clone(), overlay.key.clone());
                add_by_kind(&mut kinds, &subject, &key, overlay);
            }
            layouts_of(&mut trees, kinds, lay)?;
            for overlay in &positioned {
                if overlay.matched != overlay.held {
                    return Ok(error(format!(
                        "Overlay {} has {} values for subjects the document has no {} for",
                        owners.written(&overlay.key),
                        overlay.held - overlay.matched,
                        overlay.subject
                    ))?);
                }
            }
            Ok(())
        })?;
        drop(trees);
        let mut document = store.document()?;
        written.append_to(&spec, &mut document);
        Ok(document)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::overlay::error::Refusal;
    use crate::spec::Spec;

    const SPEC: &str = include_str!("../../../../../corpus/specs/micro-sbom.json");
    const OVERLAYS: &str = include_str!("../../../../../src/overlay/micro-sbom-overlays.json");
    const DOCUMENT: &str = concat!(
        r#"{"spec":"micro-sbom","version":1,"k":[{"i":"a@1"}],"d":[{"p":0}],"#,
        r#""g":[{"d":[0],"n":"main"}],"m":[{"d":[0],"k":"."},{"k":"b"}],"#,
        r#""w":[{"m":[0],"r":0}],"p":[{"t":"example","w":[0]}]}"#
    );

    // A store of DOCUMENT, its overlays, and its producer, workspace and members.
    fn held() -> (Store, Held, [i32; 4]) {
        let spec = Arc::new(Spec::compile(SPEC).expect("a spec"));
        let subjects: Vec<String> = spec.subjects.iter().map(|s| s.name.clone()).collect();
        let registry = || Registry::compile(&[OVERLAYS], &subjects).expect("a registry");
        let mut store = Store::new(spec.clone());
        let numbering = store.load(DOCUMENT.as_bytes()).expect("a document");
        let node =
            |kind: &str, at: usize| numbering.tables[spec.kind_named(kind).expect("a kind")][at];
        let nodes = [
            node("producer", 0),
            node("workspace", 0),
            node("member", 0),
            node("member", 1),
        ];
        let held = Held::new(&registry(), registry()).expect("overlays");
        (store, held, nodes)
    }

    fn refusal(set: Read<()>) -> String {
        match set {
            Err(Refusal::Overlay(error)) => error.message(),
            Err(Refusal::Fail(fail)) => format!("{fail:?}"),
            other => panic!("not refused: {:?}", other.is_ok()),
        }
    }

    #[test]
    fn holds_each_distinct_value_of_a_repeatable_overlay_once() {
        let (mut store, mut held, [p, w, m, _]) = held();
        for file in ["b", "a", "b"] {
            let value = format!(r#"{{"file":"{file}"}}"#);
            held.set(&store, "definedAt", &[p, w, m], &value)
                .expect("a value");
        }
        let document = held.document(&mut store).expect("a document");
        assert!(document.ends_with(
            r#""o":[{"e":[[0,1]],"n":"definedAt","s":[0,0],"u":1},{"e":["a","b"],"n":"definedAt//file","s":[],"u":2}]}"#
        ), "{document}");
    }

    #[test]
    fn refuses_a_second_value_of_a_single_valued_overlay() {
        let (store, mut held, [p, w, ..]) = held();
        held.set(&store, "environment", &[p, w], r#"{"A":"1"}"#)
            .expect("a value");
        held.set(&store, "environment", &[p, w], r#"{"A":"1"}"#)
            .expect("an equal value");
        assert_eq!(
            refusal(held.set(&store, "environment", &[p, w], r#"{"A":"2"}"#)),
            "O3: overlay environment has two values for one workspace"
        );
    }

    #[test]
    fn refuses_value_text_i_json_or_its_parser_refuses() {
        let (store, mut held, [p, w, ..]) = held();
        for text in [r#"{"A":"1","A":"2"}"#, "{\"A\":\"\u{ffff}\"}", "{", "{} x"] {
            assert!(matches!(
                held.set(&store, "environment", &[p, w], text),
                Err(Refusal::Fail(Fail::Text(message))) if message.starts_with("Overlay environment value text: ")
            ));
        }
    }

    #[test]
    fn refuses_a_value_its_type_refuses() {
        let (store, mut held, [p, w, ..]) = held();
        assert_eq!(
            refusal(held.set(&store, "environment", &[p, w], r#"{"A":1}"#)),
            r#"O3: overlay environment refuses the value {"A":1}"#
        );
    }

    #[test]
    fn refuses_once_the_store_rolls_back_nodes_a_value_names() {
        let (mut store, mut held, [p, w, ..]) = held();
        let other = DOCUMENT.replace("a@1", "c@1").replace("example", "other");
        held.set(&store, "environment", &[p, w], "{}")
            .expect("a value");
        let mark = store.mark();
        store
            .add_document(other.as_bytes(), false)
            .expect("a document");
        store.roll_back(mark);
        held.document(&mut store)
            .expect("values a roll-back leaves alone");
        let before = store.size();
        let mark = store.mark();
        store
            .add_document(other.as_bytes(), false)
            .expect("a document");
        let spec = store.shared_spec().clone();
        let added = |kind: &str| {
            (before..store.size())
                .map(|node| node as i32)
                .find(|&node| spec.kinds[store.records().kind_of(node) as usize].name == kind)
                .expect("an added node")
        };
        let path = [added("producer"), added("workspace")];
        held.set(&store, "environment", &path, "{}")
            .expect("a value set after a harmless roll-back");
        store.roll_back(mark);
        let rolled_back = "The store rolled back nodes overlay values name";
        assert!(refusal(held.document(&mut store).map(|_| ())).contains(rolled_back));
        store
            .add_document(other.as_bytes(), false)
            .expect("a document");
        assert!(refusal(held.set(&store, "environment", &path, "{}")).contains(rolled_back));
        assert!(refusal(held.document(&mut store).map(|_| ())).contains(rolled_back));
    }

    #[test]
    fn refuses_a_path_that_names_no_subject() {
        let (store, mut held, [p, w, m, _]) = held();
        assert!(refusal(held.set(&store, "environment", &[p], "{}")).contains("by 1 nodes"));
        assert!(refusal(held.set(&store, "environment", &[p, m], "{}")).contains("as a workspace"));
        assert!(refusal(held.set(&store, "environment", &[w, w], "{}")).contains("as a producer"));
    }

    #[test]
    fn refuses_a_value_of_a_subject_the_document_lacks() {
        let (mut store, mut held, [p, w, _, b]) = held();
        held.set(&store, "definedAt", &[p, w, b], r#"{"file":"x"}"#)
            .expect("a member");
        assert!(
            refusal(held.document(&mut store).map(|_| ()))
                .contains("has 1 values for subjects the document has no member for")
        );
    }
}
