use serde_json::{Value, json};

use std::sync::Arc;

use crate::build::Builder;
use crate::lockfile::encoding::Graph;
use crate::lockfile::form::{LockfileForm, bind_extensions};
use crate::lockfile::roles::Roles;
use crate::lockfile::single_member::single_member_graph;
use crate::lockfile::write::{GroupInput, LockfileWriter, MemberInput, Subjects};
use crate::spec::Spec;
use crate::store::Store;
use crate::work::{Done, Fail};

const MICRO_SBOM: &str = include_str!("../../../../corpus/specs/micro-sbom.json");

fn with_params(params: Value) -> Spec {
    let mut spec: Value = serde_json::from_str(MICRO_SBOM).expect("the spec is JSON");
    let extension = &mut spec["extensions"][0]["params"];
    for (name, value) in params.as_object().expect("params") {
        extension[name] = value.clone();
    }
    Spec::compile(&spec.to_string()).expect("a spec")
}

fn refusal(spec: &Spec) -> String {
    match bind_extensions(spec) {
        Err(Fail::Error(message)) => message,
        Err(_) => panic!("refused otherwise than with an error"),
        Ok(_) => panic!("bound"),
    }
}

#[test]
fn binds_the_lockfile_form_to_the_walks_and_slots_the_spec_names() {
    let spec = Spec::compile(MICRO_SBOM).expect("a spec");
    let bound = bind_extensions(&spec).expect("bound");
    assert_eq!(bound.len(), 1);
    assert_eq!(bound[0].rule, "W13");
    assert_eq!(bound[0].declarations(), "declarations");
}

#[test]
fn refuses_parameters_that_do_not_fit_the_spec() {
    for (params, detail) in [
        (json!({ "walk": "nowhere" }), "names no walk for walk"),
        (
            json!({ "groups": "package" }),
            "walks from no group its members list",
        ),
        (json!({ "via": "origin" }), "names no slot origin"),
        (
            json!({ "unreached": "group" }),
            "reads its unreached otherwise than its groups",
        ),
        (
            json!({ "flags": ["unresolved", "dev"] }),
            "names no flag dev",
        ),
        (
            json!({ "labels": ["package", "nothing"] }),
            "names no kind nothing",
        ),
        (json!({ "scope": ["workspace"] }), "has no scope"),
        (json!({ "labels": "package" }), "has no list labels"),
        (
            json!({ "flags": ["unresolved", "unresolved"] }),
            "lists a flag twice",
        ),
    ] {
        assert_eq!(
            refusal(&with_params(params)),
            format!("Spec extension {}: {detail}", LockfileForm::NAME)
        );
    }
}

#[test]
fn refuses_an_extension_no_check_is_registered_for() {
    let mut spec: Value = serde_json::from_str(MICRO_SBOM).expect("the spec is JSON");
    spec["extensions"][0]["name"] = json!("elsewhere");
    let spec = Spec::compile(&spec.to_string()).expect("a spec");
    assert_eq!(
        refusal(&spec),
        "Spec extension elsewhere has no registered check"
    );
}

fn writer(spec: &Spec) -> Done<LockfileWriter> {
    LockfileWriter::new(spec, &["unresolved".into(), "incomplete".into()])
}

fn writer_refusal(spec: &Spec) -> String {
    match writer(spec) {
        Err(Fail::Error(message)) => message,
        Err(_) => panic!("refused otherwise than with an error"),
        Ok(_) => panic!("bound"),
    }
}

#[test]
fn refuses_to_write_with_labels_other_than_packages_and_members() {
    assert_eq!(
        writer_refusal(&with_params(json!({ "labels": ["package"] }))),
        "Spec extension lockfileForm cannot write a workspace: its labels are not member's package and member"
    );
}

fn store() -> Store {
    Store::new(Arc::new(Spec::compile(MICRO_SBOM).expect("a spec")))
}

fn kind(store: &Store, name: &str) -> i32 {
    store.spec().kind_named(name).expect("a kind") as i32
}

fn package(store: &mut Store, id: &str) -> i32 {
    let input = [kind(store, "package"), id.encode_utf16().count() as i32];
    let text: Vec<u16> = id.encode_utf16().collect();
    store.add(&input, &text).expect("a package")
}

fn producer(store: &mut Store, workspace: i32) -> i32 {
    let input = [
        kind(store, "producer"),
        1,
        Builder::ABSENT,
        Builder::ABSENT,
        1,
        workspace,
    ];
    store.add(&input, &[u16::from(b't')]).expect("a producer")
}

fn group(name: &str, flags: u32, direct: Vec<u32>) -> GroupInput {
    GroupInput {
        name: name.into(),
        flags,
        direct,
    }
}

fn subjects(subjects: Vec<i32>, keys: &[&str], flags: Vec<u32>, children: &[Vec<u32>]) -> Subjects {
    let graph = Graph::new(vec![0; subjects.len()], children);
    Subjects {
        subjects,
        keys: keys.iter().map(|&key| key.to_string()).collect(),
        flags,
        child_start: graph.child_start,
        children: graph.children,
    }
}

#[test]
fn writes_a_workspace_that_reads_back_as_its_package_graph() {
    let mut store = store();
    let (root, a, b) = (
        package(&mut store, "pkg:root"),
        package(&mut store, "pkg:a"),
        package(&mut store, "pkg:b"),
    );
    let mut writer = writer(store.spec()).expect("bound");
    let member = MemberInput {
        key: "pkg:root".into(),
        package: Some(root),
        groups: vec![group("deps", 0, vec![0])],
    };
    let positions = subjects(
        vec![a, b, !0],
        &["pkg:root"],
        vec![0, 1, 0],
        &[vec![1, 2], vec![], vec![]],
    );
    writer
        .add_member(member, positions, &[], &[])
        .expect("added");
    let written = writer.write(&mut store, "pkg:root").expect("written");
    let producer = producer(&mut store, written.workspace);
    let roles = writer.roles();
    let graph = single_member_graph(store.spec(), store.records(), roles, producer, "deps")
        .expect("one member");
    assert_eq!(graph.packages, vec![root, a, b]);
    assert_eq!(graph.flags, vec![0, 0, 1]);
    assert_eq!(graph.depends_on, vec![vec![a], vec![b, root], vec![]]);
    assert_eq!(
        single_member_graph(store.spec(), store.records(), roles, producer, "other").err(),
        Some("The root member has one group, other, with no replacements".into())
    );
}

#[test]
fn leaves_the_store_as_it_was_when_a_write_is_refused() {
    let mut store = store();
    let document = r#"{"spec":"micro-sbom","version":1,"k":[{"i":"pkg:a"}],"m":[{"k":"x"}],"w":[{"r":0,"m":[0]}],"p":[{"t":"t","w":[0]}]}"#;
    store.load(document.as_bytes()).expect("loaded");
    let mut writer = writer(store.spec()).expect("bound");
    let member = MemberInput {
        key: "app".into(),
        package: None,
        groups: vec![group("main", 0, vec![0])],
    };
    let positions = subjects(vec![!0], &["app"], vec![0], &[vec![]]);
    writer
        .add_member(member, positions, &[], &[])
        .expect("added");
    let (size, strings) = (store.size(), store.string_count());
    assert!(matches!(
        writer.write(&mut store, "app"),
        Err(Fail::Error(message)) if message == "A loaded store takes no cycles"
    ));
    assert_eq!((store.size(), store.string_count()), (size, strings));
}

#[test]
fn refuses_a_module_dependency_on_a_member_it_does_not_have() {
    let mut store = store();
    let mut writer = writer(store.spec()).expect("bound");
    let member = MemberInput {
        key: "app".into(),
        package: None,
        groups: vec![group("main", 0, vec![0])],
    };
    let positions = subjects(vec![!0], &["lib"], vec![0], &[vec![]]);
    writer
        .add_member(member, positions, &[], &[])
        .expect("added");
    assert!(matches!(
        writer.write(&mut store, "app"),
        Err(Fail::Record { rule, message }) if rule == "W3b" && message == "W3b: the workspace has no member lib"
    ));
}

#[test]
fn refuses_a_member_keyed_twice() {
    let store = store();
    let mut writer = writer(store.spec()).expect("bound");
    let member = || MemberInput {
        key: "app".into(),
        package: None,
        groups: vec![],
    };
    let none = || subjects(vec![], &[], vec![], &[]);
    writer
        .add_member(member(), none(), &[], &[])
        .expect("added");
    assert!(matches!(
        writer.add_member(member(), none(), &[], &[]),
        Err(Fail::Record { rule, message }) if rule == "W3c" && message == "W3c: the workspace has a member app already"
    ));
}

#[test]
fn maps_flags_from_the_writers_order_to_the_specs() {
    let roles = Roles::bind(&with_params(json!({}))).expect("bound");
    let order = roles
        .flag_order(&["incomplete".into(), "unresolved".into()])
        .expect("ordered");
    assert_eq!(
        (
            order.to_spec(1),
            order.to_spec(2),
            order.to_spec(3),
            order.to_spec(4)
        ),
        (Some(2), Some(1), Some(3), None)
    );
    assert_eq!((order.from_spec(1), order.from_spec(2)), (2, 1));
    for names in [
        vec!["unresolved"],
        vec!["unresolved", "unresolved"],
        vec!["unresolved", "other"],
    ] {
        let names: Vec<String> = names.into_iter().map(String::from).collect();
        assert!(matches!(
            roles.flag_order(&names),
            Err(Fail::Error(message)) if message.starts_with("Spec extension lockfileForm cannot write a workspace: it lists flags unresolved, incomplete, not ")
        ));
    }
}

#[test]
fn refuses_flags_no_form_has() {
    let store = store();
    let mut writer = writer(store.spec()).expect("bound");
    let member = MemberInput {
        key: "app".into(),
        package: None,
        groups: vec![],
    };
    assert!(matches!(
        writer.add_member(member, subjects(vec![!0], &["lib"], vec![1], &[vec![]]), &[], &[]),
        Err(Fail::Error(message)) if message == "No dependency form has a member subject and flags 1"
    ));
}

#[test]
fn refuses_a_root_that_is_not_the_one_member() {
    let mut spec: Value = serde_json::from_str(MICRO_SBOM).expect("the spec is JSON");
    let rules = spec["nodeRules"].as_array_mut().expect("node rules");
    rules.retain(|rule| rule["rule"] != "W3");
    let spec = Spec::compile(&spec.to_string()).expect("a spec");
    let roles = Roles::bind(&spec).expect("bound");
    let mut store = Store::new(Arc::new(spec));
    let document = r#"{"spec":"micro-sbom","version":1,"k":[{"i":"pkg:a"},{"i":"pkg:b"}],"g":[{"n":"deps"}],"m":[{"k":"pkg:a","p":0,"d":[0]},{"k":"pkg:b","p":1}],"w":[{"r":0,"m":[1]}],"p":[{"t":"t","w":[0]}]}"#;
    store.load(document.as_bytes()).expect("loaded");
    let producer_kind = kind(&store, "producer");
    let producer = (0..store.size() as i32)
        .find(|&node| store.records().kind_of(node) == producer_kind)
        .expect("a producer");
    assert_eq!(
        single_member_graph(store.spec(), store.records(), &roles, producer, "deps").err(),
        Some("The workspace is not one member with a package".into())
    );
}
