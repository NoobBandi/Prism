//! Tool registry and dispatch. (owned by tools/policy implementer)

use std::collections::BTreeMap;
use std::sync::Arc;

use prism_protocol::{AgentMode, ToolSpec};

use super::DynTool;

/// Tools that come and go while a conversation runs (MCP servers).
pub type ToolSource = Arc<dyn Fn() -> Vec<DynTool> + Send + Sync>;

/// Which tools a filtered registry keeps (see [`ToolRegistry::filtered`]).
pub type ToolFilter = Arc<dyn Fn(&dyn super::Tool) -> bool + Send + Sync>;

#[derive(Clone, Default)]
pub struct ToolRegistry {
    tools: BTreeMap<String, DynTool>,
    dynamic: Option<ToolSource>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }
    /// Registry with all built-in tools (read_file, list_dir, grep, repo_map,
    /// write_file, apply_patch, shell, update_plan, web_fetch).
    pub fn builtin() -> Self {
        let mut r = Self::new();
        r.register(Arc::new(super::ReadFile));
        r.register(Arc::new(super::ListDir));
        r.register(Arc::new(super::Grep));
        r.register(Arc::new(super::RepoMap));
        r.register(Arc::new(super::WriteFile));
        r.register(Arc::new(super::ApplyPatch));
        r.register(Arc::new(super::Shell));
        r.register(Arc::new(super::ShellOutput));
        r.register(Arc::new(super::ShellStop));
        r.register(Arc::new(super::UpdatePlan));
        r.register(Arc::new(super::WebFetch));
        r
    }
    pub fn register(&mut self, tool: DynTool) {
        self.tools.insert(tool.name().to_string(), tool);
    }
    /// Take out the fixed tools whose name `drop` accepts.
    pub fn remove_where(&mut self, drop: impl Fn(&str) -> bool) {
        self.tools.retain(|name, _| !drop(name));
    }
    /// Also offer the tools `source` returns, asked again on every lookup.
    /// Fixed tools win over dynamic ones with the same name.
    pub fn set_dynamic(&mut self, source: ToolSource) {
        self.dynamic = Some(source);
    }
    fn dynamic_tools(&self) -> Vec<DynTool> {
        match &self.dynamic {
            Some(f) => f().into_iter().filter(|t| !self.tools.contains_key(t.name())).collect(),
            None => Vec::new(),
        }
    }
    pub fn get(&self, name: &str) -> Option<DynTool> {
        self.tools.get(name).cloned().or_else(|| self.dynamic_tools().into_iter().find(|t| t.name() == name))
    }
    /// A copy offering only the tools `keep` accepts (dynamic ones included,
    /// checked on every lookup).
    pub fn filtered(&self, keep: ToolFilter) -> Self {
        let tools = self.tools.iter().filter(|(_, t)| keep(t.as_ref())).map(|(k, t)| (k.clone(), t.clone())).collect();
        let dynamic = self.dynamic.clone().map(|src| -> ToolSource {
            let keep = keep.clone();
            Arc::new(move || src().into_iter().filter(|t| keep(t.as_ref())).collect())
        });
        Self { tools, dynamic }
    }
    /// Whether `name` is a registered read-only tool (unknown tools: false).
    pub fn is_read_only(&self, name: &str) -> bool {
        self.get(name).map(|t| t.is_read_only()).unwrap_or(false)
    }
    /// Registered tool names (sorted).
    pub fn names(&self) -> Vec<String> {
        let mut n: Vec<String> = self.tools.keys().cloned().collect();
        n.extend(self.dynamic_tools().iter().map(|t| t.name().to_string()));
        n.sort();
        n
    }
    /// Specs to advertise to the model. `Plan` mode: only tools that can't
    /// change files (read-only ones such as update_plan, and web_fetch).
    pub fn specs(&self, mode: AgentMode) -> Vec<ToolSpec> {
        let dynamic = self.dynamic_tools();
        self.tools
            .values()
            .chain(dynamic.iter())
            .filter(|t| mode == AgentMode::Build || !t.changes_files())
            .map(|t| t.spec())
            .collect()
    }
}
