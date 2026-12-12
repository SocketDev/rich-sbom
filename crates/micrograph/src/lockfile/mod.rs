pub mod encoding;
pub mod form;
pub mod roles;
pub mod single_member;
#[cfg(test)]
mod tests;
pub mod write;

use crate::graph::document::Problem;
use crate::graph::layout::Layout;
use crate::graph::problems::core_graph;
use crate::graph::records::Records;
use crate::spec::Spec;
use crate::work::Done;
use form::{Declared, LockfileForm, bind_extensions};

/// The spec's extensions on a document's JSON text, past its own rules: a
/// document that breaks those gets their breaks alone.
pub fn extension_problems<'a>(
    spec: &Spec,
    json: &[u8],
    declared: impl Fn(&str) -> Option<Declared<'a>>,
) -> Done<Vec<Problem>> {
    let extensions = bind_extensions(spec)?;
    let core = core_graph(spec, json)?;
    let Some((layout, records)) = core.graph else {
        return Ok(core.problems);
    };
    extension_breaks(spec, &extensions, &layout, &records, declared)
}

/// The breaks of `extensions` in a document whose own rules hold.
pub fn extension_breaks<'a>(
    spec: &Spec,
    extensions: &[LockfileForm],
    layout: &Layout,
    records: &Records,
    declared: impl Fn(&str) -> Option<Declared<'a>>,
) -> Done<Vec<Problem>> {
    let mut problems = Vec::new();
    for extension in extensions {
        let declared = declared(extension.declarations());
        for problem in extension.breaks(spec, records, declared.as_ref())? {
            problems.push(problem.placed(spec, layout));
        }
    }
    Ok(problems)
}
