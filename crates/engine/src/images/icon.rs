//! A group's icon, drawn by an image model in the group's room: `/icon` and
//! the lead's `group_icon` tool both end here. The pictures are ordinary
//! generations of the image library that also say which group they are for;
//! the room shows them and the person takes one.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use prism_protocol::Group;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use super::{host, Generation};

/// Pictures to choose from.
pub const COUNT: u32 = 4;
/// No configured provider has an image model.
pub const NO_MODEL: &str = "no_image_model";
/// This group's icon is being drawn already.
pub const BUSY: &str = "icon_busy";

/// What a generation is an icon for.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IconFor {
    pub group: String,
    /// The same while it is drawn and afterwards.
    pub ask: String,
    /// What was asked for; empty: Prism chose from what the group does.
    #[serde(default)]
    pub text: String,
    /// "clay" or "pixel"; empty: cut paper, unless `text` names a style.
    #[serde(default)]
    pub style: String,
    /// The member that had it drawn; empty: the person (`/icon`).
    #[serde(default)]
    pub by: String,
}

/// A generation and the image session it is kept in.
#[derive(Debug, Clone, Serialize)]
pub struct Drawn {
    pub session_id: String,
    pub generation: Generation,
}

/// The icons being drawn, one at a time per group.
pub struct Icons {
    tx: broadcast::Sender<Drawn>,
    running: Mutex<HashMap<String, Drawn>>,
}

impl Default for Icons {
    fn default() -> Self {
        Self { tx: broadcast::channel(64).0, running: Mutex::default() }
    }
}

impl Icons {
    /// Every start and end.
    pub fn subscribe(&self) -> broadcast::Receiver<Drawn> {
        self.tx.subscribe()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Drawn>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Everything drawn for the group, oldest first, with what is being drawn.
    pub fn of(&self, group: &str) -> Vec<Drawn> {
        let now = self.lock().get(group).cloned();
        let mut out: Vec<Drawn> = sessions()
            .into_iter()
            .flat_map(|s| s.generations.into_iter().map(move |generation| Drawn { session_id: s.id.clone(), generation }))
            .filter(|d| d.generation.icon.as_ref().is_some_and(|i| i.group == group && now.as_ref().and_then(|n| n.generation.icon.as_ref()).is_none_or(|n| n.ask != i.ask)))
            .collect();
        out.extend(now);
        out.sort_by(|a, b| a.generation.created_at.cmp(&b.generation.created_at));
        out
    }

    pub(crate) fn begin(&self, group: &str, d: Drawn) -> anyhow::Result<()> {
        let mut running = self.lock();
        if running.contains_key(group) {
            anyhow::bail!(BUSY);
        }
        running.insert(group.to_string(), d.clone());
        let _ = self.tx.send(d);
        Ok(())
    }

    pub(crate) fn end(&self, group: &str, d: Drawn) {
        self.lock().remove(group);
        let _ = self.tx.send(d);
    }
}

fn sessions() -> Vec<super::ImageSession> {
    std::fs::read_dir(super::root()).into_iter().flatten().flatten().filter_map(|e| super::load(&e.file_name().to_string_lossy()).ok()).collect()
}

/// The image session the group's icons are kept in: one per group.
pub(crate) fn session_of(group: &str) -> Option<String> {
    sessions().into_iter().find(|s| s.generations.iter().any(|g| g.icon.as_ref().is_some_and(|i| i.group == group))).map(|s| s.id)
}

/// The provider and model the newest picture was made with, if `usable`.
pub(crate) fn last_model(usable: impl Fn(&str) -> bool) -> Option<(String, String)> {
    let pictures = sessions().into_iter().flat_map(|s| s.generations).filter(|g| g.kind.is_none() && g.status == "done" && usable(&g.provider));
    pictures.max_by(|a, b| a.created_at.cmp(&b.created_at)).map(|g| (g.provider, g.model))
}

/// Whether the model can draw from words alone.
pub(crate) async fn from_words(host: &host::Host, model: &str) -> bool {
    super::takes(host, model).await.refs.min == 0
}

fn line(s: &str, n: usize) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(n).collect()
}

/// What the model is asked for. The group's name comes first: the start is the
/// title in the image library. No quotes round it: models like to write quoted
/// words into the picture.
pub fn prompt(g: &Group, text: &str, style: &str) -> String {
    let mut roles: Vec<String> = vec![];
    for m in &g.members {
        let r = line(if m.title.trim().is_empty() { &m.name } else { &m.title }, 40);
        if !r.is_empty() && !roles.contains(&r) && roles.len() < 6 {
            roles.push(r);
        }
    }
    let about: Vec<String> = [line(&g.description, 200), format!("roles: {}", roles.join(", "))].into_iter().filter(|s| !s.is_empty()).collect();
    let text = line(text, 400);
    let shows = if text.is_empty() {
        "It shows one concrete, instantly recognisable object that stands for this work.".to_string()
    } else {
        format!("The person asked for: {text}.")
    };
    let style = match style {
        "clay" => "Style: a soft 3D clay render with rounded matte forms, gentle studio light and a soft shadow, on a calm pastel background.",
        "pixel" => "Style: chunky pixel art with large crisp square pixels and a small palette, on a plain dark background.",
        _ => "Unless a style is asked for above: a cut-paper collage of a few large flat paper shapes in warm coral, yellow, sage green and soft blue laid over each other, on a light paper background.",
    };
    format!(
        "{}: app icon for this team ({}). {shows} {style} \
One single subject, centred and large, with a bold simple silhouette that is still clear at 40 pixels. The background fills the whole square to its edges. \
No text, letters, numbers, border, frame, rounded corners or mock-up.",
        line(&g.name, 80),
        about.join("; ")
    )
}

/// Draws in the background and tells `icons` when it is done.
pub(crate) struct Order {
    pub icons: Arc<Icons>,
    pub provider_id: String,
    pub provider: prism_config::ProviderConfig,
    pub api_key: Option<String>,
    pub model: String,
    pub prompt: String,
    pub icon: IconFor,
}

/// Starts drawing; the pictures are told through [`Icons::subscribe`].
pub(crate) async fn start(o: Order) -> anyhow::Result<Drawn> {
    let host = host::of(&o.provider).ok_or_else(|| anyhow::anyhow!(super::UNSUPPORTED_MESSAGE))?;
    let caps = super::takes(&host, &o.model).await;
    let n = COUNT.min(caps.count.max(1));
    // An icon is small: the lowest resolution does.
    let tier = caps.tiers.iter().find(|t| t.id == "1K").or(caps.tiers.last()).map(|t| t.id.clone()).unwrap_or_default();
    let ratio = if caps.ratios.iter().any(|r| r == "1:1") { "1:1" } else { "auto" };
    let quality = caps.quality.first().cloned();
    let session_id = session_of(&o.icon.group).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let pending = Drawn {
        session_id: session_id.clone(),
        generation: Generation {
            id: o.icon.ask.clone(),
            prompt: o.prompt.clone(),
            provider: o.provider_id.clone(),
            model: o.model.clone(),
            n,
            created_at: super::now(),
            status: "running".into(),
            icon: Some(o.icon.clone()),
            ..Default::default()
        },
    };
    let group = o.icon.group.clone();
    o.icons.begin(&group, pending.clone())?;
    let mut failed = pending.clone();
    tokio::spawn(async move {
        let done = super::generate(super::GenerateRequest {
            session_id: Some(&session_id),
            provider_id: &o.provider_id,
            provider: &o.provider,
            api_key: o.api_key,
            model: &o.model,
            prompt: &o.prompt,
            size: super::Size::Of { tier: &tier, ratio },
            n,
            references: &[],
            seed: None,
            negative: None,
            quality: quality.as_deref(),
            trusted_references: false,
            icon: Some(o.icon),
        })
        .await;
        let d = match done {
            Ok((s, generation)) => Drawn { session_id: s.id, generation },
            Err(e) => {
                failed.generation.status = "error".into();
                failed.generation.error = Some(format!("{e:#}"));
                failed
            }
        };
        o.icons.end(&group, d);
    });
    Ok(pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(titles: &[&str]) -> Group {
        let members: Vec<_> = titles.iter().enumerate().map(|(i, t)| serde_json::json!({"id": format!("m{i}"), "name": format!("Name {i}"), "title": t, "provider": "p", "model": "m"})).collect();
        serde_json::from_value(serde_json::json!({"id": "g", "name": "Site\nteam", "description": "Builds  the site", "members": members, "lead": "m0"})).unwrap()
    }

    #[test]
    fn the_prompt_says_who_the_group_is() {
        let p = prompt(&group(&["Editor", "", "Editor"]), "", "");
        assert!(p.starts_with("Site team: app icon"), "{p}");
        assert!(p.contains("Builds the site; roles: Editor, Name 1)"), "{p}");
        assert!(p.contains("one concrete") && p.contains("cut-paper"), "{p}");
    }

    #[test]
    fn the_persons_words_and_style_come_first() {
        let p = prompt(&group(&["Editor"]), " a red\nfox ", "pixel");
        assert!(p.contains("The person asked for: a red fox."), "{p}");
        assert!(p.contains("pixel art") && !p.contains("cut-paper"), "{p}");
        assert!(prompt(&group(&["Editor"]), &"x".repeat(5000), "").len() < 2000);
    }

    #[test]
    fn one_at_a_time_for_a_group() {
        let icons = Icons::default();
        let mut told = icons.subscribe();
        let d = Drawn { session_id: "s".into(), generation: Generation::default() };
        icons.begin("g", d.clone()).unwrap();
        assert_eq!(icons.begin("g", d.clone()).unwrap_err().to_string(), BUSY);
        icons.begin("other", d.clone()).unwrap();
        icons.end("g", d.clone());
        icons.begin("g", d).unwrap();
        // The one refused was not told to anybody.
        assert_eq!(std::iter::from_fn(|| told.try_recv().ok()).count(), 4);
    }
}
