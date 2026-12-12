pub mod encoding;
pub mod form;
pub mod roles;
pub mod single_member;
#[cfg(test)]
mod tests;
pub mod write;

use crate::graph::document::{NodeProblem, Problem};
use crate::graph::layout::Layout;
use crate::graph::problems::{Validation, core_graph};
use crate::graph::records::Records;
use crate::spec::Spec;
use crate::work::Done;
use form::{Declared, FormBreaks, LockfileForm, bind_extensions};

/// The spec's extensions on a document's JSON text, past its own rules: a
/// document that breaks those gets their breaks alone.
pub fn extension_problems<'a>(
    spec: &Spec,
    json: &[u8],
    declared: impl Fn(&str) -> Option<Declared<'a>>,
) -> Done<Validation> {
    let extensions = bind_extensions(spec)?;
    let core = core_graph(spec, json)?;
    let Some((layout, records)) = core.graph else {
        return Ok(Validation {
            problems: core.problems,
            unknown: core.unknown,
            unchecked: Vec::new(),
        });
    };
    let Breaks {
        problems,
        unchecked,
    } = extension_breaks(spec, &extensions, &layout, &records, declared)?;
    Ok(Validation {
        problems,
        unknown: core.unknown,
        unchecked,
    })
}

/// What the spec's extensions find: their breaks, and where they could not judge.
pub struct Breaks {
    pub problems: Vec<Problem>,
    pub unchecked: Vec<Problem>,
}

/// The breaks of `extensions` in a document whose own rules hold.
pub fn extension_breaks<'a>(
    spec: &Spec,
    extensions: &[LockfileForm],
    layout: &Layout,
    records: &Records,
    declared: impl Fn(&str) -> Option<Declared<'a>>,
) -> Done<Breaks> {
    let mut found = Breaks {
        problems: Vec::new(),
        unchecked: Vec::new(),
    };
    for extension in extensions {
        let declared = declared(extension.declarations());
        let FormBreaks {
            problems,
            unchecked,
        } = extension.breaks(spec, records, declared.as_ref())?;
        let place = |problem: NodeProblem| problem.placed(spec, layout);
        found.problems.extend(problems.into_iter().map(place));
        found.unchecked.extend(unchecked.into_iter().map(place));
    }
    Ok(found)
}
