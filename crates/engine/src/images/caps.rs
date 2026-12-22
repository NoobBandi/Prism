//! What an image model takes: resolutions, shapes, how many pictures, how many
//! references, a seed, words to avoid. Declared in `image_models.toml`; the
//! page draws only the controls a model has, and sizes are worked out here.

use std::sync::OnceLock;

use anyhow::{anyhow, bail};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Tier {
    pub id: String,
    /// `side * side` is the most pixels a picture of this tier may have.
    pub side: u32,
    /// Only without reference pictures.
    #[serde(default)]
    pub text_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Refs {
    #[serde(default)]
    pub min: u32,
    pub max: u32,
    pub mb: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Caps {
    #[serde(default, skip_serializing)]
    ids: Vec<String>,
    /// False for a model Prism has no description of (the plain set).
    #[serde(default = "yes")]
    pub known: bool,
    pub tiers: Vec<Tier>,
    /// "tier" or "omit"; absent: a shape must be chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto: Option<String>,
    #[serde(default, skip_serializing)]
    ratio_max: f64,
    /// The shapes on offer, "W:H".
    #[serde(default)]
    pub ratios: Vec<String>,
    /// Pictures a request may ask for, at most.
    pub count: u32,
    pub refs: Refs,
    #[serde(default)]
    pub seed: bool,
    /// Characters of "what to avoid"; 0: the model doesn't take it.
    #[serde(default)]
    pub negative: u32,
}

fn yes() -> bool {
    true
}

const RATIOS: [&str; 9] = ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9", "9:21"];

/// Sizes for a model without a description: the ones Prism always sent.
const PLAIN: [(&str, &str); 5] =
    [("1:1", "1024*1024"), ("4:3", "1280*960"), ("3:4", "960*1280"), ("16:9", "1280*720"), ("9:16", "720*1280")];

fn table() -> &'static Vec<Caps> {
    #[derive(Deserialize)]
    struct File {
        model: Vec<Caps>,
    }
    static T: OnceLock<Vec<Caps>> = OnceLock::new();
    T.get_or_init(|| {
        let mut models = toml::from_str::<File>(include_str!("../../image_models.toml")).expect("image_models.toml").model;
        for m in &mut models {
            m.ratios = RATIOS.iter().filter(|r| ratio(r).is_some_and(|v| v.max(1.0 / v) <= m.ratio_max)).map(|r| r.to_string()).collect();
        }
        models
    })
}

/// `id` itself, or a dated snapshot of it.
pub(super) fn covers(id: &str, model: &str) -> bool {
    model
        .strip_prefix(id)
        .is_some_and(|rest| rest.is_empty() || rest.strip_prefix('-').is_some_and(|d| d.starts_with("20") && d.chars().all(|c| c.is_ascii_digit() || c == '-')))
}

pub fn of(model: &str) -> Caps {
    let name = model.rsplit('/').next().unwrap_or(model).to_ascii_lowercase();
    table().iter().find(|c| c.ids.iter().any(|id| covers(id, &name))).cloned().unwrap_or_else(|| Caps {
        ids: vec![],
        known: false,
        tiers: vec![Tier { id: "1K".into(), side: 1024, text_only: false }],
        auto: None,
        ratio_max: 2.0,
        ratios: PLAIN.iter().map(|(r, _)| r.to_string()).collect(),
        count: 4,
        refs: Refs { min: 0, max: 1, mb: 10 },
        seed: false,
        negative: 0,
    })
}

/// "3:4" → 0.75.
fn ratio(s: &str) -> Option<f64> {
    let (w, h) = s.split_once(':')?;
    let (w, h): (f64, f64) = (w.trim().parse().ok()?, h.trim().parse().ok()?);
    (w > 0.0 && h > 0.0).then_some(w / h)
}

impl Caps {
    /// The `size` to send for a tier and a shape ("auto": the model's choice).
    /// `None`: send no size.
    pub fn size(&self, tier: &str, shape: &str, with_refs: bool) -> anyhow::Result<Option<String>> {
        let t = self.tiers.iter().find(|t| t.id == tier).ok_or_else(|| anyhow!("this model has no {tier} resolution"))?;
        if t.text_only && with_refs {
            bail!("{tier} is not available with reference images");
        }
        if shape == "auto" {
            return match self.auto.as_deref() {
                Some("tier") => Ok(Some(t.id.clone())),
                Some(_) => Ok(None),
                None => bail!("this model needs an aspect ratio"),
            };
        }
        if !self.ratios.iter().any(|r| r == shape) {
            bail!("this model has no {shape} aspect ratio");
        }
        if !self.known {
            return Ok(PLAIN.iter().find(|(r, _)| *r == shape).map(|(_, s)| s.to_string()));
        }
        let r = ratio(shape).ok_or_else(|| anyhow!("bad aspect ratio {shape}"))?;
        // Down to multiples of 16, so never above the tier's pixels.
        let side = f64::from(t.side);
        let fit = |v: f64| ((v / 16.0 + 1e-6).floor() * 16.0) as u32;
        Ok(Some(format!("{}*{}", fit(side * r.sqrt()), fit(side / r.sqrt()))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_reads_and_covers_snapshots() {
        assert_eq!(of("wan2.7-image-pro").refs.max, 9);
        assert_eq!(of("wan2.7-image-pro-2026-05-01").tiers.len(), 3);
        assert_eq!(of("wan2.7-image").tiers.len(), 2);
        assert_eq!(of("Qwen/qwen-image-3.0-pro").negative, 500);
        // Another model that only starts alike isn't covered.
        assert!(!of("wan2.7-image-proto").known);
        assert!(!of("qwen-image-plus").known);
        for m in table() {
            assert!(m.count >= 1 && !m.tiers.is_empty() && m.ratios.contains(&"1:1".to_string()), "{:?}", m.ids);
        }
    }

    #[test]
    fn sizes_stay_within_the_tier_and_near_the_shape() {
        for m in table() {
            for t in &m.tiers {
                for r in &m.ratios {
                    let s = m.size(&t.id, r, false).unwrap().unwrap();
                    let (w, h) = s.split_once('*').map(|(w, h)| (w.parse::<u64>().unwrap(), h.parse::<u64>().unwrap())).unwrap();
                    assert!(w * h <= u64::from(t.side).pow(2), "{s} over {}", t.id);
                    // The documented floors: 768² (Wan), 512² (Qwen).
                    assert!(w * h >= 768 * 768, "{s} too small");
                    let want = ratio(r).unwrap();
                    assert!((w as f64 / h as f64 / want - 1.0).abs() < 0.04, "{s} for {r}");
                }
            }
        }
        // wan2.6-t2i's narrow window: 1280² to 1440² pixels.
        let c = of("wan2.6-t2i");
        for r in &c.ratios {
            let s = c.size("1K", r, false).unwrap().unwrap();
            let (w, h) = s.split_once('*').map(|(w, h)| (w.parse::<u64>().unwrap(), h.parse::<u64>().unwrap())).unwrap();
            assert!(w * h >= 1280 * 1280, "{s}");
        }
    }

    #[test]
    fn auto_and_text_only() {
        let c = of("wan2.7-image-pro");
        assert_eq!(c.size("2K", "auto", true).unwrap().as_deref(), Some("2K"));
        assert_eq!(c.size("4K", "1:1", false).unwrap().as_deref(), Some("4096*4096"));
        assert!(c.size("4K", "auto", true).is_err());
        assert_eq!(of("qwen-image-3.0").size("1K", "auto", false).unwrap(), None);
        // A model without a description: today's five sizes, a shape to choose.
        let u = of("something-new");
        assert_eq!(u.size("1K", "16:9", false).unwrap().as_deref(), Some("1280*720"));
        assert!(u.size("1K", "auto", false).is_err() && u.size("2K", "1:1", false).is_err());
    }
}
