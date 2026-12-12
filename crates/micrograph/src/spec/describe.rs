use serde_json::{Value, json};

use crate::util::js::MAX_SAFE_INTEGER;

use super::{
    EdgeSet, IdentityField, Level, LiftForm, Match, NodeCheck, Param, ParseStep, PathTrie,
    RecordBlock, Spec, UnionPart, WalkFlag,
};

impl Spec {
    /// The compiled spec as JSON, which the host's typed spec is read from.
    pub fn describe(&self) -> String {
        self.description().to_string()
    }

    fn description(&self) -> Value {
        json!({
            "name": self.name,
            "version": whole(self.version),
            "inputTypeMember": self.input_type_member,
            "rules": {
                "header": self.rules.header,
                "version": self.rules.version,
                "record": self.rules.record,
                "member": self.rules.member,
                "target": self.rules.target,
                "form": self.rules.form,
                "emptyList": self.rules.empty_list,
                "lists": self.rules.lists,
                "blocks": self.rules.blocks,
                "shared": self.rules.shared,
                "reachable": self.rules.reachable,
                "unknown": self.rules.unknown,
            },
            "kinds": self.kinds.iter().map(|kind| json!({
                "index": kind.index,
                "name": kind.name,
                "block": kind.block,
                "blockKey": kind.block_key,
                "keys": keys(&kind.keys),
                "strings": kind.strings.iter().map(|field| json!({
                    "name": field.name,
                    "key": field.key,
                    "optional": field.optional,
                    "host": field.host,
                })).collect::<Vec<_>>(),
                "flagNames": kind.flag_names,
                "flagKeys": kind.flag_keys,
                "identity": kind.identity.iter().map(|field| match field {
                    IdentityField::String(string) => json!({ "string": string }),
                    IdentityField::Flag(flag) => json!({ "flag": flag }),
                }).collect::<Vec<_>>(),
                "roles": kind.roles,
                "arities": kind.arities.iter().map(|arity| arity.name()).collect::<Vec<_>>(),
                "forms": kind.forms.iter().map(|form| json!({
                    "index": form.index,
                    "name": form.name,
                    "slots": form.slots.iter().map(|slot| json!({
                        "role": slot.role,
                        "name": slot.name,
                        "key": slot.key,
                        "arity": slot.arity.name(),
                        "required": slot.required,
                        "target": slot.target,
                        "targetKind": slot.target_kind,
                    })).collect::<Vec<_>>(),
                    "flags": form.flags,
                    "parse": form.parse.iter().map(|step| match step {
                        ParseStep::String { string } => json!({ "string": string }),
                        ParseStep::Slot { slot } => json!({ "slot": slot }),
                    }).collect::<Vec<_>>(),
                    "required": form.required,
                    "allowed": form.allowed,
                })).collect::<Vec<_>>(),
                "defaultForm": kind.default_form,
                "discriminators": kind.discriminators,
                "inputMembers": kind.input_members,
                "cyclic": kind.cyclic,
            })).collect::<Vec<_>>(),
            "blocks": self.blocks,
            "declarations": record_block(&self.declarations),
            "chunks": record_block(&self.chunks),
            "overlays": record_block(&self.overlays),
            "roots": self.roots,
            "stringColumns": self.string_columns,
            "nodeRules": self.node_rules.iter().map(|rules| rules.iter().map(|rule| json!({
                "rule": rule.rule,
                "detail": rule.detail,
                "builder": rule.builder,
                "test": node_check(rule.check),
            })).collect::<Vec<_>>()).collect::<Vec<_>>(),
            "cycles": edge_set(&self.cycles),
            "references": edge_set(&self.references),
            "reachedWithin": self.reached_within.as_ref().map(|within| json!({
                "rule": within.rule,
                "scope": within.scope,
                "within": within.within,
                "listed": tries(&within.listed),
                "own": tries(&within.own),
                "step": within.step,
                "kind": within.kind,
                "form": within.form,
                "target": within.target,
            })),
            "numbering": self.numbering.as_ref().map(|numbering| json!({
                "rule": numbering.rule,
                "kind": numbering.kind,
                "step": numbering.step,
                "roots": tries(&numbering.roots),
            })),
            "walks": self.walks.iter().map(|walk| json!({
                "name": walk.name,
                "from": walk.from,
                "roots": walk.roots,
                "step": walk.step,
                "node": walk.node,
                "rewrite": walk.rewrite.map(|rewrite| json!({
                    "slot": rewrite.slot,
                    "from": rewrite.from,
                    "to": rewrite.to,
                })),
                "cross": walk.cross.map(|cross| json!({
                    "via": cross.via,
                    "into": cross.into,
                    "enter": cross.enter,
                    "match": cross.match_,
                })),
                "unresolved": walk.unresolved.map(walk_flag),
                "incomplete": walk.incomplete.map(walk_flag),
            })).collect::<Vec<_>>(),
            "subjects": self.subjects.iter().map(|subject| json!({
                "name": subject.name,
                "levels": subject.levels.iter().enumerate().map(|(at, level)| self::level(at, level)).collect::<Vec<_>>(),
                "kinds": subject.kinds,
                "keys": subject.keys,
            })).collect::<Vec<_>>(),
            "lifts": self.lifts.iter().map(|lift| match lift.form {
                LiftForm::Name { slot } => json!({ "from": lift.from, "to": lift.to, "form": "name", "slot": slot }),
                form => json!({ "from": lift.from, "to": lift.to, "form": form.name() }),
            }).collect::<Vec<_>>(),
            "domain": self.domain.as_ref().map(|domain| json!({
                "walk": domain.walk,
                "package": domain.package,
                "dependencies": { "kind": domain.dependencies.kind, "slot": domain.dependencies.slot },
                "uses": domain.uses,
                "unreached": domain.unreached,
                "workspace": domain.workspace,
                "reads": domain.reads,
            })),
            "rebinding": self.rebinding.as_ref().map(|rebinding| json!({
                "match": rebinding.matches.iter().map(|(kind, matched)| match matched {
                    Match::Position => json!({ "kind": kind, "position": true }),
                    Match::Identity { identity, via } => json!({ "kind": kind, "identity": identity, "via": via }),
                }).collect::<Vec<_>>(),
                "via": rebinding.via.iter().map(|(kind, slot)| json!({ "kind": kind, "slot": slot })).collect::<Vec<_>>(),
                "prefixes": rebinding.prefixes,
            })),
            "extensions": self.extensions.iter().map(|extension| json!({
                "name": extension.name,
                "rule": extension.rule,
                "params": extension.params.iter().map(|(name, value)| json!({
                    "name": name,
                    "value": match value {
                        Param::One(one) => json!(one),
                        Param::Many(many) => json!(many),
                    },
                })).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        })
    }
}

/// A whole number as JavaScript writes it, so equal values read back equal.
fn whole(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn node_check(check: NodeCheck) -> Value {
    match check {
        NodeCheck::NonEmpty { slot } => json!({ "check": "nonEmpty", "slot": slot }),
        NodeCheck::ListedIn { slot, list } => {
            json!({ "check": "listedIn", "slot": slot, "list": list })
        }
        NodeCheck::DistinctBy { slot, field } => {
            json!({ "check": "distinctBy", "slot": slot, "field": field })
        }
        NodeCheck::DistinctByUnlessAlike { slot, field } => {
            json!({ "check": "distinctByUnlessAlike", "slot": slot, "field": field })
        }
        NodeCheck::FunctionalPairs { slot, from, to } => {
            json!({ "check": "functionalPairs", "slot": slot, "from": from, "to": to })
        }
        NodeCheck::TwoOfOne { from, to, via } => {
            json!({ "check": "twoOfOne", "from": from, "to": to, "via": via })
        }
    }
}

fn edge_set(set: &EdgeSet) -> Value {
    json!({
        "rule": set.rule,
        "edges": set.edges.iter().map(|edge| json!({
            "kind": edge.kind,
            "slot": edge.slot,
            "form": edge.form,
            "withinCycle": edge.within_cycle,
        })).collect::<Vec<_>>(),
    })
}

/// Flat in preorder, so a long path nests no description.
fn tries(tries: &[PathTrie]) -> Value {
    let mut steps = Vec::new();
    let mut pending: Vec<(usize, &PathTrie)> = tries.iter().rev().map(|trie| (0, trie)).collect();
    while let Some((depth, trie)) = pending.pop() {
        steps.push(json!({ "depth": depth, "slot": trie.slot, "leaf": trie.leaf }));
        pending.extend(trie.below.iter().rev().map(|below| (depth + 1, below)));
    }
    Value::Array(steps)
}

fn walk_flag(flag: WalkFlag) -> Value {
    json!({ "node": flag.node, "from": flag.from })
}

fn level(at: usize, level: &Level) -> Value {
    match level {
        Level::Block { kind } => json!({ "type": "block", "kind": kind }),
        Level::Slot { slot, kind } => json!({ "type": "slot", "slot": slot, "kind": kind }),
        Level::Walk { walk, kind } => json!({ "type": "walk", "walk": walk, "kind": kind }),
        Level::Union { parts, kind } => json!({
            "type": "union",
            "parts": parts.iter().map(|part| match part {
                UnionPart::Each { each, walk } => json!({ "each": each, "walk": walk }),
                UnionPart::Level { walk } => json!({ "level": at - 2, "walk": walk }),
            }).collect::<Vec<_>>(),
            "kind": kind,
        }),
        Level::Reach {
            roots,
            step,
            collect,
            reached,
            kind,
        } => json!({
            "type": "reach",
            "roots": tries(roots),
            "step": step,
            "collect": tries(collect),
            "reached": reached,
            "kind": kind,
        }),
    }
}

fn keys(keys: &[(String, String)]) -> Value {
    Value::Object(
        keys.iter()
            .map(|(name, key)| (name.clone(), Value::String(key.clone())))
            .collect(),
    )
}

fn record_block(block: &RecordBlock) -> Value {
    json!({ "name": block.name, "key": block.key, "keys": keys(&block.keys) })
}
