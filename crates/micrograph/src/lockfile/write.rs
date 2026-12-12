use rustc_hash::FxHashMap;

use crate::build::list_refusal;
use crate::graph::records::Records;
use crate::lockfile::encoding::{AddedMember, Encoding, Graph, Workspace};
use crate::lockfile::roles::{FlagOrder, Roles, kind_of, text_at};
use crate::spec::Spec;
use crate::store::Store;
use crate::util::interner::Symbol;
use crate::util::js::compare_code_units;
use crate::work::{Done, Fail, error};

enum Label {
    Package(i32),
    Member(String),
}

pub struct GroupInput {
    pub name: String,
    pub flags: u32,
    pub direct: Vec<u32>,
}

pub struct MemberInput {
    pub key: String,
    pub package: Option<i32>,
    pub groups: Vec<GroupInput>,
}

/// A member's positions: each a stored package, or `!k` for the member
/// keyed `keys[k]`, with its flag bits in the writer's order of the flags.
pub struct Subjects {
    pub subjects: Vec<i32>,
    pub keys: Vec<String>,
    pub flags: Vec<u32>,
    pub child_start: Vec<u32>,
    pub children: Vec<u32>,
}

struct MemberGroup {
    name: String,
    form: usize,
    encoded: usize,
}

struct Member {
    key: String,
    package: Option<i32>,
    groups: Vec<MemberGroup>,
}

pub struct Encoded {
    encoding: Encoding,
    root: usize,
}

/// The nodes a workspace was written as.
pub struct Written {
    pub workspace: i32,
    pub members: Vec<i32>,
    /// Per member, its groups' nodes.
    pub groups: Vec<Vec<i32>>,
    /// Per dependency id, its dependency's node, or -1 for one no dependency stands for.
    pub dependencies: Vec<i32>,
}

/// A workspace's members, written to a store in lockfile form (§5) as one batch.
pub struct LockfileWriter {
    roles: Roles,
    flags: FlagOrder,
    workspace: Workspace,
    labels: Vec<Label>,
    packages: FxHashMap<i32, u32>,
    keys: FxHashMap<String, u32>,
    members: Vec<Member>,
    member_of: FxHashMap<String, usize>,
}

impl LockfileWriter {
    /// Takes flag bits in `flags`' order, which lists the flags the spec's
    /// `lockfileForm` does.
    pub fn new(spec: &Spec, flags: &[String]) -> Done<LockfileWriter> {
        let roles = Roles::bind(spec)?;
        Ok(LockfileWriter {
            flags: roles.flag_order(flags)?,
            workspace: Workspace::new(roles.flag_count()),
            roles,
            labels: Vec::new(),
            packages: FxHashMap::default(),
            keys: FxHashMap::default(),
            members: Vec::new(),
            member_of: FxHashMap::default(),
        })
    }

    pub fn roles(&self) -> &Roles {
        &self.roles
    }

    fn label(&mut self, subject: i32, keys: &[String]) -> u32 {
        let next = self.labels.len() as u32;
        if subject >= 0 {
            return *self.packages.entry(subject).or_insert_with(|| {
                self.labels.push(Label::Package(subject));
                next
            });
        }
        let key = &keys[!subject as usize];
        if let Some(&label) = self.keys.get(key) {
            return label;
        }
        self.keys.insert(key.clone(), next);
        self.labels.push(Label::Member(key.clone()));
        next
    }

    /// The caller keeps `subjects`' children and lists, the groups' directs,
    /// `declarations` and `asked` within its positions, and the starts in order.
    pub fn add_member(
        &mut self,
        member: MemberInput,
        subjects: Subjects,
        declarations: &[u32],
        asked: &[u32],
    ) -> Done<AddedMember> {
        if subjects.flags.len() != subjects.subjects.len() {
            return error(format!(
                "{} flags for {} positions",
                subjects.flags.len(),
                subjects.subjects.len()
            ));
        }
        if self.member_of.contains_key(&member.key) {
            return Err(Fail::Record {
                rule: self.roles.distinct_keys.clone(),
                message: format!(
                    "{}: the workspace has a member {} already",
                    self.roles.distinct_keys, member.key
                ),
            });
        }
        let flags = self.roles.flag_count();
        // A content is a label shifted past the flags, in an i32.
        if (self.labels.len() + subjects.subjects.len()) as u64 >= 1 << (31 - flags) {
            return error(format!(
                "{} subjects are more than a workspace takes",
                subjects.subjects.len()
            ));
        }
        let shape = self.roles.shape();
        let mut bits_at = Vec::with_capacity(subjects.flags.len());
        for (&subject, &given) in subjects.subjects.iter().zip(&subjects.flags) {
            if subject < 0 && !subject as usize >= subjects.keys.len() {
                return error(format!("No member key {}", !subject));
            }
            let kind = if subject < 0 {
                shape.member
            } else {
                self.roles.package_kind
            };
            match self.flags.to_spec(given) {
                Some(bits) if self.roles.dependency_form(kind, bits).is_some() => {
                    bits_at.push(bits)
                }
                _ => return self.roles.no_form(shape.dependency, kind, given),
            }
        }
        let mut forms = Vec::with_capacity(member.groups.len());
        for group in &member.groups {
            let form = self
                .flags
                .to_spec(group.flags)
                .and_then(|bits| self.roles.group_form(bits));
            let Some(form) = form else {
                return error(format!(
                    "No {} form has flags {}",
                    self.roles.name(shape.group),
                    group.flags
                ));
            };
            forms.push(form);
        }
        let mut contents = Vec::with_capacity(subjects.subjects.len());
        for (&subject, &bits) in subjects.subjects.iter().zip(&bits_at) {
            contents.push(((self.label(subject, &subjects.keys) << flags) | bits) as i32);
        }
        let graph = Graph {
            contents,
            child_start: subjects.child_start,
            children: subjects.children,
        };
        let mut groups = member.groups;
        let directs: Vec<Vec<u32>> = groups
            .iter_mut()
            .map(|group| std::mem::take(&mut group.direct))
            .collect();
        let added = self
            .workspace
            .add_member(&graph, &directs, declarations, asked);
        self.member_of
            .insert(member.key.clone(), self.members.len());
        self.members.push(Member {
            key: member.key,
            package: member.package,
            groups: groups
                .into_iter()
                .zip(forms)
                .zip(&added.groups)
                .map(|((group, form), &encoded)| MemberGroup {
                    name: group.name,
                    form,
                    encoded: encoded as usize,
                })
                .collect(),
        });
        Ok(added)
    }

    fn package_in(&self, store: &Store, node: i32) -> Done<()> {
        if store.records().kind_of(node) != self.roles.package_kind {
            return error(format!(
                "Node {node} is no {}",
                self.roles.name(self.roles.package_kind)
            ));
        }
        Ok(())
    }

    fn member_at(&self, key: &str) -> Option<usize> {
        self.member_of.get(key).copied()
    }

    // §5's tie order: packages before members, a package by its id and a
    // member by its key, in code-unit order.
    fn label_rank(&self, store: &Store) -> Done<Vec<u32>> {
        let records = store.records();
        let mut keyed = Vec::with_capacity(self.labels.len());
        for (label, subject) in self.labels.iter().enumerate() {
            let (kind, text) = match subject {
                Label::Package(node) => {
                    self.package_in(store, *node)?;
                    let Some(id) = text_at(records, *node, self.roles.id) else {
                        return error(format!(
                            "{} {node} has no id",
                            self.roles.name(self.roles.package_kind)
                        ));
                    };
                    (self.roles.package_kind, id)
                }
                Label::Member(key) => (self.roles.shape().member, key.as_str()),
            };
            keyed.push((kind != self.roles.package_kind, text, label));
        }
        keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| compare_code_units(a.1, b.1)));
        let mut rank = vec![0; self.labels.len()];
        for (at, &(_, _, label)) in keyed.iter().enumerate() {
            rank[label] = at as u32;
        }
        Ok(rank)
    }

    /// The workspace rooted at the member keyed `root`, encoded for
    /// `write_encoded`; reads the store and changes nothing.
    pub fn encode(&self, store: &Store, root: &str) -> Done<Encoded> {
        let Some(root) = self.member_at(root) else {
            return error(format!("The workspace has no member {root}"));
        };
        let rank = self.label_rank(store)?;
        for member in &self.members {
            if let Some(package) = member.package {
                self.package_in(store, package)?;
            }
        }
        for label in &self.labels {
            if let Label::Member(key) = label
                && self.member_at(key).is_none()
            {
                return Err(Fail::Record {
                    rule: self.roles.reached_within.clone(),
                    message: format!(
                        "{}: the workspace has no member {key}",
                        self.roles.reached_within
                    ),
                });
            }
        }
        Ok(Encoded {
            encoding: self.workspace.finish(&rank),
            root,
        })
    }

    /// A refused write leaves the store as it was.
    pub fn write_encoded(&self, store: &mut Store, encoded: &Encoded) -> Done<Written> {
        let mark = store.mark();
        let written = self.commit(store, &encoded.encoding, encoded.root);
        if written.is_err() {
            store.roll_back(mark);
        }
        written
    }

    /// Writes the workspace rooted at the member keyed `root`; a refused
    /// write leaves the store as it was.
    pub fn write(&self, store: &mut Store, root: &str) -> Done<Written> {
        let encoded = self.encode(store, root)?;
        self.write_encoded(store, &encoded)
    }

    fn commit(&self, store: &mut Store, encoding: &Encoding, root: usize) -> Done<Written> {
        let spec = store.shared_spec().clone();
        let shape = self.roles.shape();
        let row = |at: usize| !(at as i32);
        let flags = self.roles.flag_count();
        let mut keys = Vec::with_capacity(self.members.len());
        let mut names = Vec::with_capacity(self.members.len());
        for member in &self.members {
            keys.push(store.intern(&member.key)?);
            names.push(
                member
                    .groups
                    .iter()
                    .map(|group| store.intern(&group.name))
                    .collect::<Done<Vec<Symbol>>>()?,
            );
        }
        let mut next = encoding.contents.len();
        let mut replacement_start = Vec::with_capacity(encoding.groups.len() + 1);
        replacement_start.push(next);
        for group in &encoding.groups {
            next += group.replacements.len();
            replacement_start.push(next);
        }
        let mut member_start = next;
        let mut groups_of = Vec::with_capacity(self.members.len());
        for member in &self.members {
            groups_of.push(member_start);
            member_start += member.groups.len();
        }
        let workspace = member_start + self.members.len();

        let mut batch = Records::default();
        let mut push =
            |kind: i32, form: usize, strings: &[(usize, Symbol)], lists: &[(usize, &[i32])]| {
                push_row(&spec, &mut batch, kind, form, strings, lists)
            };
        let mut depends_on = Vec::new();
        for (at, &content) in encoding.contents.iter().enumerate() {
            let (label, bits) = (content as u32 >> flags, content as u32 & ((1 << flags) - 1));
            let (kind, subject) = match &self.labels[label as usize] {
                Label::Package(node) => (self.roles.package_kind, *node),
                Label::Member(key) => match self.member_at(key) {
                    Some(at) => (shape.member, row(member_start + at)),
                    None => return error(format!("The workspace has no member {key}")),
                },
            };
            let Some(form) = self.roles.dependency_form(kind, bits) else {
                return self.roles.no_form(shape.dependency, kind, bits);
            };
            depends_on.clear();
            depends_on.extend(encoding.depends_on[at].iter().map(|&to| row(to as usize)));
            push(
                shape.dependency,
                form,
                &[],
                &[(shape.via, &[subject]), (shape.depends_on, &depends_on)],
            )?;
        }
        let replacement_form = kind_of(&spec, self.roles.replacement)?.default_form;
        for group in &encoding.groups {
            for &(from, to) in &group.replacements {
                push(
                    self.roles.replacement,
                    replacement_form,
                    &[],
                    &[
                        (shape.from, &[row(from as usize)]),
                        (shape.to, &[row(to as usize)]),
                    ],
                )?;
            }
        }
        for (member, names) in self.members.iter().zip(&names) {
            for (group, &name) in member.groups.iter().zip(names) {
                let encoded = group.encoded;
                let direct: Vec<i32> = encoding.groups[encoded]
                    .direct
                    .iter()
                    .map(|&at| row(at as usize))
                    .collect();
                let replacements: Vec<i32> = (replacement_start[encoded]
                    ..replacement_start[encoded + 1])
                    .map(row)
                    .collect();
                push(
                    shape.group,
                    group.form,
                    &[(self.roles.name, name)],
                    &[(shape.direct, &direct), (shape.replacements, &replacements)],
                )?;
            }
        }
        let member_form = kind_of(&spec, shape.member)?.default_form;
        for (at, (member, &key)) in self.members.iter().zip(&keys).enumerate() {
            let package: Vec<i32> = member.package.into_iter().collect();
            let groups: Vec<i32> = (groups_of[at]..groups_of[at] + member.groups.len())
                .map(row)
                .collect();
            push(
                shape.member,
                member_form,
                &[(self.roles.key, key)],
                &[(self.roles.package, &package), (shape.groups, &groups)],
            )?;
        }
        let members: Vec<i32> = (member_start..workspace).map(row).collect();
        let unreached: Vec<i32> = encoding
            .unreached
            .iter()
            .map(|&at| row(at as usize))
            .collect();
        push(
            shape.scope,
            kind_of(&spec, shape.scope)?.default_form,
            &[],
            &[
                (self.roles.root, &[row(member_start + root)]),
                (shape.members, &members),
                (shape.unreached, &unreached),
            ],
        )?;

        let nodes = store.commit_records(&batch)?;
        Ok(Written {
            workspace: nodes[workspace],
            members: nodes[member_start..workspace].to_vec(),
            groups: self
                .members
                .iter()
                .zip(&groups_of)
                .map(|(member, &start)| nodes[start..start + member.groups.len()].to_vec())
                .collect(),
            dependencies: encoding
                .dependency_of
                .iter()
                .map(|&at| usize::try_from(at).map_or(-1, |at| nodes[at]))
                .collect(),
        })
    }
}

// Refused as `Builder::commit` refuses a row whose form lacks a list.
fn push_row(
    spec: &Spec,
    batch: &mut Records,
    kind: i32,
    form: usize,
    strings: &[(usize, Symbol)],
    lists: &[(usize, &[i32])],
) -> Done<()> {
    let declared = kind_of(spec, kind)?;
    let found = &declared.forms[form];
    let mut row_strings = vec![None; declared.strings.len()];
    for &(field, symbol) in strings {
        row_strings[field] = Some(symbol);
    }
    let mut row_lists: Vec<&[i32]> = vec![&[]; found.slots.len()];
    for &(slot, list) in lists {
        row_lists[slot] = list;
    }
    for (slot, list) in found.slots.iter().zip(&row_lists) {
        if let Some(refused) = list_refusal(&declared.name, found, slot, list.len()) {
            return error(refused);
        }
    }
    batch.push_row(declared.index, form, &row_strings, row_lists);
    Ok(())
}
