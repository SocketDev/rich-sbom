use crate::work::Fail;

/// A break of O1 to O4 at an overlay, a spot or a declared type, by its key
/// until `Owners::written` names it as the document does.
#[derive(Debug, Clone, PartialEq)]
pub struct OverlayError {
    pub rule: &'static str,
    pub overlay: String,
    pub detail: String,
}

impl OverlayError {
    pub fn new(rule: &'static str, overlay: impl Into<String>, detail: impl Into<String>) -> Self {
        OverlayError {
            rule,
            overlay: overlay.into(),
            detail: detail.into(),
        }
    }

    pub fn message(&self) -> String {
        format!("{}: overlay {} {}", self.rule, self.overlay, self.detail)
    }
}

/// The host's limits on reading (§8), as `GraphBudgetError` names them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Budget {
    Tree,
    Item,
}

impl Budget {
    pub fn name(self) -> &'static str {
        match self {
            Budget::Tree => "treeBudget",
            Budget::Item => "itemBudget",
        }
    }
}

/// Why reading overlays stopped.
#[derive(Debug)]
pub enum Refusal {
    Overlay(OverlayError),
    Budget { budget: Budget, limit: f64 },
    Fail(Fail),
}

impl From<OverlayError> for Refusal {
    fn from(error: OverlayError) -> Self {
        Refusal::Overlay(error)
    }
}

impl From<Fail> for Refusal {
    fn from(fail: Fail) -> Self {
        Refusal::Fail(fail)
    }
}

pub type Read<T> = Result<T, Refusal>;

pub fn refused<T>(
    rule: &'static str,
    overlay: impl Into<String>,
    detail: impl Into<String>,
) -> Read<T> {
    Err(Refusal::Overlay(OverlayError::new(rule, overlay, detail)))
}
