//! The lockfile cases of the language-neutral corpus (`corpus/format/lockfile*.jsonl`), run natively.

use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};

use micrograph::{Declared, LockfileGraph, LockfileWorkspace, Problem, Spec, extension_problems};

fn corpus() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    std::env::var_os("MICROGRAPH_CORPUS").map_or_else(|| root.join("corpus"), |dir| root.join(dir))
}

fn lines(path: &str) -> Vec<String> {
    let at = corpus().join(path);
    fs::read_to_string(&at)
        .unwrap_or_else(|problem| panic!("{}: {problem}", at.display()))
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

fn numbers(value: &Value) -> Vec<u32> {
    value.as_array().map_or_else(Vec::new, |list| {
        list.iter()
            .map(|item| {
                item.as_u64()
                    .unwrap_or_else(|| panic!("{item} is no position")) as u32
            })
            .collect()
    })
}

fn lists(value: &Value) -> Vec<Vec<u32>> {
    value
        .as_array()
        .unwrap_or_else(|| panic!("{value} is no list"))
        .iter()
        .map(numbers)
        .collect()
}

fn encoded(case: &Value) -> Value {
    let flags = case["flags"].as_u64().expect("flags") as u32;
    let members = case["members"].as_array().expect("members");
    let labels = members
        .iter()
        .flat_map(|member| numbers(&member["contents"]))
        .map(|content| (content >> flags) as usize + 1)
        .max()
        .unwrap_or(0);
    let mut workspace = LockfileWorkspace::new(flags);
    let added: Vec<Value> = members
        .iter()
        .map(|member| {
            let contents = numbers(&member["contents"]).into_iter().map(|content| content as i32).collect();
            let graph = LockfileGraph::new(contents, &lists(&member["children"]));
            let added = workspace.add_member(
                &graph,
                &lists(&member["groups"]),
                &numbers(&member["declarations"]),
                &numbers(&member["asked"]),
            );
            json!({ "groups": added.groups, "declarations": added.declarations, "uses": added.uses })
        })
        .collect();
    let encoding = workspace.finish(&(0..labels as u32).collect::<Vec<_>>());
    json!({
        "members": added,
        "contents": encoding.contents,
        "dependsOn": encoding.depends_on,
        "dependencyOf": encoding.dependency_of,
        "groups": encoding.groups.iter().map(|group| json!({
            "direct": group.direct,
            "replacements": group.replacements.iter().map(|&(from, to)| [from, to]).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "unreached": encoding.unreached,
    })
}

#[test]
fn lockfile_encoder_corpus() {
    let mut failed = Vec::new();
    let cases = lines("format/lockfile.jsonl");
    for line in &cases {
        let case: Value = serde_json::from_str(line).expect("a case is JSON");
        let found = encoded(&case);
        if found != case["expected"] {
            failed.push(format!(
                "{}\n  expected {}\n  found    {found}",
                case["name"], case["expected"]
            ));
        }
    }
    assert!(!cases.is_empty(), "the corpus has no encoder cases");
    assert!(
        failed.is_empty(),
        "{} of {} cases differ:\n{}",
        failed.len(),
        cases.len(),
        failed.join("\n")
    );
}

#[derive(serde::Deserialize)]
struct RawCase<'a> {
    #[serde(borrow)]
    document: &'a serde_json::value::RawValue,
}

fn problem_json(
    Problem {
        rule,
        block,
        at,
        detail,
    }: Problem,
) -> Value {
    let mut problem = json!({ "rule": rule, "detail": detail });
    if let Some(block) = block {
        problem["block"] = json!(block);
    }
    if let Some(at) = at {
        problem["at"] = json!(at);
    }
    problem
}

#[test]
fn lockfile_form_corpus() {
    let spec =
        Spec::compile(&fs::read_to_string(corpus().join("specs/micro-sbom.json")).expect("a spec"))
            .expect("a spec");
    let mut failed = Vec::new();
    let cases = lines("format/lockfile-form.jsonl");
    for line in &cases {
        let case: Value = serde_json::from_str(line).expect("a case is JSON");
        // A Value sorts members, and a micrograph's block order is a rule (W11).
        let raw: RawCase = serde_json::from_str(line).expect("a case is JSON");
        let declared = &case["declared"];
        let paths: Vec<i32> = if declared.is_null() {
            Vec::new()
        } else {
            lists(&declared["paths"])
                .concat()
                .into_iter()
                .map(|at| at as i32)
                .collect()
        };
        let found = extension_problems(&spec, raw.document.get().as_bytes(), |name| {
            if declared.is_null() || declared["name"] != name {
                return None;
            }
            Declared::of(&spec, declared["subject"].as_str()?, &paths)
        })
        .unwrap_or_else(|fail| panic!("{}: {fail:?}", case["name"]));
        let found = Value::Array(found.problems.into_iter().map(problem_json).collect());
        if found != case["expected"] {
            failed.push(format!(
                "{}\n  expected {}\n  found    {found}",
                case["name"], case["expected"]
            ));
        }
    }
    assert!(!cases.is_empty(), "the corpus has no lockfile form cases");
    assert!(
        failed.is_empty(),
        "{} of {} cases differ:\n{}",
        failed.len(),
        cases.len(),
        failed.join("\n")
    );
}

#[test]
fn lockfile_form_refuses_declarations_it_cannot_read() {
    let spec =
        Spec::compile(&fs::read_to_string(corpus().join("specs/micro-sbom.json")).expect("a spec"))
            .expect("a spec");
    let line = lines("format/lockfile-form.jsonl")
        .into_iter()
        .find(|line| line.contains("\"declared\""))
        .expect("a case with declarations");
    let raw: RawCase = serde_json::from_str(&line).expect("a case is JSON");
    let refusal = |levels: Vec<i32>, paths: &[i32]| match extension_problems(
        &spec,
        raw.document.get().as_bytes(),
        |_| {
            Some(Declared {
                levels: levels.clone(),
                paths,
            })
        },
    ) {
        Err(micrograph::Fail::Error(message)) => message,
        _ => panic!("the declarations are read"),
    };
    let levels = Declared::of(&spec, "memberDependency", &[])
        .expect("a subject")
        .levels;
    assert_eq!(
        refusal(levels[..levels.len() - 1].to_vec(), &[]),
        "The declarations paths have no dependency level"
    );
    assert_eq!(
        refusal(levels, &[0]),
        "The declarations paths are not whole paths of 4 levels"
    );
}
