pub mod declarations;
pub mod forms;
pub mod held;
pub mod items;
pub mod laid_out;
pub mod pool;
pub mod texts;

use crate::overlay::chunks::chunk_spot;
use crate::overlay::error::Read;
use crate::overlay::forms::column_width;
use crate::overlay::items::written_apart;
use crate::overlay::json::{Id, Pool, json_string};
use crate::overlay::owners::Owners;
use crate::overlay::types::Type;
use crate::spec::{RecordBlock, Spec};
use crate::util::js::compare_code_units;
use crate::util::seeded::HashMap;
use crate::work::{Done, error};

use self::declarations::{Placed, place};
use self::forms::{Form, lay_out};
use self::items::{ItemWriter, Written};
use self::pool::{ChunkPool, Element, Placed as Chunked};
use self::texts::Texts;

pub use self::laid_out::write_loaded;

/// One scoped record's subjects, by an overlay's key: each one's value, or none.
pub struct Layout {
    pub key: String,
    /// Each level's index in its block.
    pub scope: Vec<u64>,
    pub subjects: Vec<Option<Id>>,
}

/// The declaration, chunk and overlay blocks as written, each record's
/// canonical JSON under its block's keys, in block order.
pub struct WrittenOverlays {
    pub declarations: Vec<String>,
    pub chunks: Vec<String>,
    pub overlays: Vec<String>,
}

enum Member {
    List(Chunked<Vec<Element>>),
    Column(Chunked<String>),
}

struct Scoped {
    name: String,
    declaration: Option<usize>,
    scope: Vec<u64>,
    subjects: usize,
    members: Vec<(&'static str, Member)>,
}

struct Writer<'a> {
    owners: &'a Owners,
    placed: Placed,
    pool: &'a mut Pool,
    texts: Texts,
    items: ItemWriter,
    chunks: ChunkPool,
    scoped: Vec<Scoped>,
}

impl Writer<'_> {
    fn written_as(owners: &Owners, placed: &Placed, spot: &str) -> (String, Option<usize>) {
        let owner = owners
            .owner_of_spot(spot)
            .expect("a writer's spots are its owners'");
        let name = format!("{}{}", owner.name, &spot[owner.key.len()..]);
        let declaration = owner
            .declared
            .as_ref()
            .map(|declared| placed.position(declared));
        (name, declaration)
    }

    fn element(
        &mut self,
        name: &str,
        lists: &str,
        space: Option<usize>,
        type_: &Type,
        value: Id,
    ) -> Done<Element> {
        Ok(
            match self.items.written(self.pool, name, space, type_, value)? {
                Written::Value(id) => Element::Value(id),
                Written::Number(number) => Element::Number(number),
                Written::Numbers(numbers) => {
                    let ids = numbers
                        .into_iter()
                        .map(|number| self.pool.number(number as f64))
                        .collect::<Done<Vec<Id>>>()?;
                    let elements = ids.iter().copied().map(Element::Value).collect();
                    match self.chunks.list(self.pool, lists, elements) {
                        Chunked::InPlace(_) => Element::Value(self.pool.array(&ids)?),
                        Chunked::Root(root) => Element::Root(root),
                    }
                }
            },
        )
    }

    fn values(
        &mut self,
        name: &str,
        member: &'static str,
        type_: &Type,
        values: Vec<Id>,
    ) -> Done<Member> {
        let space = self.items.space_of(name, type_);
        let lists = chunk_spot(name, "value");
        let elements = values
            .into_iter()
            .map(|value| self.element(name, &lists, space, type_, value))
            .collect::<Done<Vec<_>>>()?;
        Ok(Member::List(self.chunks.list(
            self.pool,
            &chunk_spot(name, member),
            elements,
        )))
    }

    fn positions(&mut self, name: &str, member: &'static str, positions: Vec<u64>) -> Done<Member> {
        let elements = positions.into_iter().map(Element::Number).collect();
        Ok(Member::List(self.chunks.list(
            self.pool,
            &chunk_spot(name, member),
            elements,
        )))
    }

    fn column(&mut self, name: &str, column: String, values: usize, sparse: bool) -> Member {
        let width = column_width(values, sparse);
        Member::Column(
            self.chunks
                .column(&chunk_spot(name, "column"), column, width),
        )
    }

    fn add(
        &mut self,
        name: &str,
        type_: &Type,
        scope: Vec<u64>,
        listed: &[Option<Id>],
    ) -> Done<()> {
        self.texts.know(self.pool, listed.iter().flatten().copied());
        let texts = &self.texts;
        let Some(form) = lay_out(listed, |x, y| texts.order(x, y)) else {
            return Ok(());
        };
        let members = match form {
            Form::Entries { at, entries } => {
                let mut members = Vec::new();
                if let Some(at) = at {
                    members.push(("at", self.positions(name, "at", at)?));
                }
                members.push(("entries", self.values(name, "entries", type_, entries)?));
                members
            }
            Form::Column {
                values,
                column,
                lengths,
            } => {
                let count = values.len();
                let column = self.column(name, column, count, false);
                let values = self.values(name, "values", type_, values)?;
                let mut members = vec![("values", values), ("column", column)];
                if let Some(lengths) = lengths {
                    members.push(("lengths", self.positions(name, "lengths", lengths)?));
                }
                members
            }
            Form::Sparse { values, at, column } => {
                let count = values.len();
                let column = self.column(name, column, count, true);
                let at = self.positions(name, "at", at)?;
                let values = self.values(name, "values", type_, values)?;
                vec![("at", at), ("values", values), ("column", column)]
            }
        };
        let (written, declaration) = Writer::written_as(self.owners, &self.placed, name);
        self.scoped.push(Scoped {
            name: written,
            declaration,
            scope,
            subjects: listed.len(),
            members,
        });
        Ok(())
    }

    fn member_text(&self, member: &Member) -> String {
        match member {
            Member::List(Chunked::InPlace(elements)) => self.chunks.list_text(self.pool, elements),
            Member::Column(Chunked::InPlace(column)) => json_string(column),
            Member::List(Chunked::Root(root)) | Member::Column(Chunked::Root(root)) => {
                self.chunks.position(*root).to_string()
            }
        }
    }
}

fn keyed(block: &RecordBlock, members: Vec<(&str, String)>) -> String {
    let mut keyed: Vec<(&str, String)> = members
        .into_iter()
        .map(|(member, text)| (block.key(member), text))
        .collect();
    keyed.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
    let members: Vec<String> = keyed
        .into_iter()
        .map(|(key, text)| format!("{}:{text}", json_string(key)))
        .collect();
    format!("{{{}}}", members.join(","))
}

fn numbers(values: &[u64]) -> String {
    let texts: Vec<String> = values.iter().map(u64::to_string).collect();
    format!("[{}]", texts.join(","))
}

/// Takes each scoped record a walk lays out.
pub type Lay<'a> = dyn FnMut(Layout) -> Read<()> + 'a;

/// The records §8 writes for overlays of `held` keys, each with the values
/// its subjects hold: declarations, chunks, each at its index in its block,
/// then the scoped records `walk` lays out, in walk order, and those of
/// their item spaces.
pub fn write_overlays(
    spec: &Spec,
    owners: &Owners,
    pool: &mut Pool,
    held: &[(String, Vec<Id>)],
    texts: Texts,
    walk: impl FnOnce(&mut Lay) -> Read<()>,
) -> Read<WrittenOverlays> {
    let mut types: HashMap<String, Type> = HashMap::default();
    let mut declared = Vec::new();
    let held: Vec<&(String, Vec<Id>)> = held
        .iter()
        .filter(|(_, values)| !values.is_empty())
        .collect();
    for (key, _) in &held {
        let Some(owner) = owners.owner(key) else {
            return Ok(error(format!("No overlay {key}"))?);
        };
        types.insert(key.clone(), owner.spec.subject_type());
        declared.extend(owner.declared.clone());
    }
    let placed = place(declared.into_iter(), &spec.declarations);
    let mut writer = Writer {
        owners,
        placed,
        pool,
        texts,
        items: ItemWriter::default(),
        chunks: ChunkPool::default(),
        scoped: Vec::new(),
    };
    for (key, values) in held {
        let type_ = &types[key];
        if written_apart(type_) {
            let mut values = values.clone();
            values.sort_unstable();
            values.dedup();
            for value in values {
                writer.items.collect(writer.pool, key, type_, value)?;
            }
        }
    }
    writer.items.number(writer.pool, &mut writer.texts);
    walk(&mut |layout| {
        let type_ = types
            .get(&layout.key)
            .expect("a walk lays out the overlays held");
        Ok(writer.add(&layout.key, type_, layout.scope, &layout.subjects)?)
    })?;
    for column in writer.items.columns(writer.pool) {
        writer.add(&column.spot, &column.type_, Vec::new(), &column.values)?;
    }
    writer.scoped.sort_by(|x, y| {
        x.declaration
            .cmp(&y.declaration)
            .then_with(|| compare_code_units(&x.name, &y.name))
    });
    let (owners, placed) = (writer.owners, &writer.placed);
    let chunks = writer.chunks.place(writer.pool, &|spot| {
        Writer::written_as(owners, placed, spot)
    });
    let chunks = chunks
        .into_iter()
        .map(|chunk| {
            let mut members = vec![("name", json_string(&chunk.name)), ("value", chunk.value)];
            if let Some(declaration) = chunk.declaration {
                members.push(("declaration", declaration.to_string()));
            }
            keyed(&spec.chunks, members)
        })
        .collect();
    let overlays = std::mem::take(&mut writer.scoped)
        .into_iter()
        .map(|scoped| {
            let mut members = vec![
                ("name", json_string(&scoped.name)),
                ("scope", numbers(&scoped.scope)),
                ("subjects", scoped.subjects.to_string()),
            ];
            if let Some(declaration) = scoped.declaration {
                members.push(("declaration", declaration.to_string()));
            }
            for (member, written) in &scoped.members {
                members.push((member, writer.member_text(written)));
            }
            keyed(&spec.overlays, members)
        })
        .collect();
    Ok(WrittenOverlays {
        declarations: writer.placed.records,
        chunks,
        overlays,
    })
}

impl WrittenOverlays {
    /// The declaration, chunk and overlay blocks, by their keys.
    pub fn blocks(self, spec: &Spec) -> Vec<(String, Vec<String>)> {
        vec![
            (spec.declarations.key.clone(), self.declarations),
            (spec.chunks.key.clone(), self.chunks),
            (spec.overlays.key.clone(), self.overlays),
        ]
    }
}
