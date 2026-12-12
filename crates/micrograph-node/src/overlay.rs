use std::panic::{self, AssertUnwindSafe};
use std::sync::Arc;

use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, Task};
use napi_derive::napi;

use micrograph::{
    DocumentOverlays, Fail, Registry, Spec, ValidateOptions, Validation, document_overlays,
    validate,
};

use crate::{
    NativeProblem, NativeSpec, NativeUnknown, failed, native_unknown, overlay_refused, thrown,
};

/// What validating found: the breaks, the parts the reader skipped, and the
/// workspaces whose W13 it could not judge for them.
#[napi(object, object_from_js = false)]
pub struct NativeValidation {
    pub problems: Vec<NativeProblem>,
    pub unknown: Vec<NativeUnknown>,
    pub unchecked: Vec<NativeProblem>,
}

impl From<Validation> for NativeValidation {
    fn from(found: Validation) -> NativeValidation {
        NativeValidation {
            unknown: native_unknown(&found.unknown),
            problems: found
                .problems
                .into_iter()
                .map(NativeProblem::from)
                .collect(),
            unchecked: found
                .unchecked
                .into_iter()
                .map(NativeProblem::from)
                .collect(),
        }
    }
}

/// A registry of overlays and shared types, compiled once for a spec.
#[napi]
pub struct NativeRegistry {
    pub(crate) spec: Arc<Spec>,
    pub(crate) registry: Arc<Registry>,
}

#[napi]
impl NativeRegistry {
    /// `declarations`: the registry as a declaration block's JSON text, its
    /// records by their members' names; `unwritten`, the overlays writers leave out.
    #[napi(constructor, catch_unwind)]
    pub fn new(
        spec: &NativeSpec,
        declarations: String,
        unwritten: Vec<String>,
    ) -> napi::Result<Self> {
        let subjects: Vec<String> = spec
            .spec
            .subjects
            .iter()
            .map(|subject| subject.name.clone())
            .collect();
        let registry = Registry::declared(&declarations, &subjects, &unwritten)
            .map_err(|error| thrown(Fail::Error(error.0)))?;
        Ok(NativeRegistry {
            spec: spec.spec.clone(),
            registry: Arc::new(registry),
        })
    }
}

/// `registry` and `built_ins`, refused unless both are of `spec`.
pub(crate) fn registries(
    spec: &Arc<Spec>,
    registry: &NativeRegistry,
    built_ins: &NativeRegistry,
) -> napi::Result<(Arc<Registry>, Arc<Registry>)> {
    if !Arc::ptr_eq(spec, &registry.spec) || !Arc::ptr_eq(spec, &built_ins.spec) {
        return Err(thrown(Fail::Error("A registry is of another spec".into())));
    }
    Ok((registry.registry.clone(), built_ins.registry.clone()))
}

#[napi(object, object_from_js = false)]
pub struct NativeDocumentOverlay {
    pub key: String,
    pub name: String,
    pub subject: String,
    pub repeatable: bool,
    /// As JSON text.
    pub value: String,
    pub uses: Vec<u32>,
    pub declared: bool,
    pub registered: bool,
}

#[napi(object, object_from_js = false)]
pub struct NativeDocumentType {
    pub name: String,
    pub shared: bool,
    /// As JSON text.
    pub value: String,
    pub uses: Vec<u32>,
}

#[napi(object, object_from_js = false)]
pub struct NativeDocumentOverlays {
    pub overlays: Vec<NativeDocumentOverlay>,
    pub types: Vec<NativeDocumentType>,
}

fn indices(uses: Vec<usize>) -> Vec<u32> {
    uses.into_iter()
        .map(|at| u32::try_from(at).expect("a type's index fits in u32"))
        .collect()
}

impl From<DocumentOverlays> for NativeDocumentOverlays {
    fn from(listed: DocumentOverlays) -> Self {
        NativeDocumentOverlays {
            overlays: listed
                .overlays
                .into_iter()
                .map(|overlay| NativeDocumentOverlay {
                    key: overlay.key,
                    name: overlay.name,
                    subject: overlay.subject,
                    repeatable: overlay.repeatable,
                    value: overlay.value.text(),
                    uses: indices(overlay.uses),
                    declared: overlay.declared,
                    registered: overlay.registered,
                })
                .collect(),
            types: listed
                .types
                .into_iter()
                .map(|type_| NativeDocumentType {
                    name: type_.name,
                    shared: type_.shared,
                    value: type_.value.text(),
                    uses: indices(type_.uses),
                })
                .collect(),
        }
    }
}

pub struct DocumentOverlaysTask {
    spec: Arc<Spec>,
    document: Buffer,
    registry: Arc<Registry>,
    built_ins: Arc<Registry>,
}

impl Task for DocumentOverlaysTask {
    type Output = DocumentOverlays;
    type JsValue = NativeDocumentOverlays;

    fn compute(&mut self) -> napi::Result<DocumentOverlays> {
        match panic::catch_unwind(AssertUnwindSafe(|| {
            document_overlays(
                &self.spec,
                &self.document,
                &self.registry,
                self.built_ins.clone(),
            )
            .map_err(overlay_refused)
        })) {
            Ok(done) => done,
            Err(cause) => Err(failed("overlay reader", cause)),
        }
    }

    fn resolve(
        &mut self,
        _: Env,
        listed: DocumentOverlays,
    ) -> napi::Result<NativeDocumentOverlays> {
        Ok(listed.into())
    }
}

/// The overlays a document has records of, from its declarations and its
/// records' names and declarations.
#[napi(ts_return_type = "Promise<NativeDocumentOverlays>")]
pub fn document_overlays_of(
    spec: &NativeSpec,
    document: Buffer,
    registry: &NativeRegistry,
    built_ins: &NativeRegistry,
) -> napi::Result<AsyncTask<DocumentOverlaysTask>> {
    let (registry, built_ins) = registries(&spec.spec, registry, built_ins)?;
    Ok(AsyncTask::new(DocumentOverlaysTask {
        spec: spec.spec.clone(),
        document,
        registry,
        built_ins,
    }))
}

#[napi(object, object_to_js = false)]
pub struct NativeValidateOptions {
    pub lockfile_form: bool,
    pub item_budget: Option<f64>,
    pub tree_budget: Option<f64>,
}

impl From<NativeValidateOptions> for ValidateOptions {
    fn from(options: NativeValidateOptions) -> Self {
        ValidateOptions {
            lockfile_form: options.lockfile_form,
            item_budget: options.item_budget,
            tree_budget: options.tree_budget.unwrap_or(f64::INFINITY),
        }
    }
}

pub struct ValidateTask {
    spec: Arc<Spec>,
    document: Buffer,
    registry: Arc<Registry>,
    built_ins: Arc<Registry>,
    options: ValidateOptions,
}

impl Task for ValidateTask {
    type Output = Validation;
    type JsValue = NativeValidation;

    fn compute(&mut self) -> napi::Result<Validation> {
        match panic::catch_unwind(AssertUnwindSafe(|| {
            validate(
                &self.spec,
                &self.document,
                &self.registry,
                self.built_ins.clone(),
                self.options,
            )
            .map_err(overlay_refused)
        })) {
            Ok(done) => done,
            Err(cause) => Err(failed("validator", cause)),
        }
    }

    fn resolve(&mut self, _: Env, found: Validation) -> napi::Result<NativeValidation> {
        Ok(NativeValidation::from(found))
    }
}

/// Every rule's breaks in a document's JSON text: the spec's own, then,
/// where those find none, its overlays' and its extensions'.
#[napi(ts_return_type = "Promise<NativeValidation>")]
pub fn validate_of(
    spec: &NativeSpec,
    document: Buffer,
    registry: &NativeRegistry,
    built_ins: &NativeRegistry,
    options: NativeValidateOptions,
) -> napi::Result<AsyncTask<ValidateTask>> {
    let (registry, built_ins) = registries(&spec.spec, registry, built_ins)?;
    Ok(AsyncTask::new(ValidateTask {
        spec: spec.spec.clone(),
        document,
        registry,
        built_ins,
        options: options.into(),
    }))
}
