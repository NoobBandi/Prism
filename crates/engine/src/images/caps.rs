//! What an image model takes: resolutions, shapes, how many pictures, how many
//! references, a seed, words to avoid. Declared in `image_models.toml`, or read
//! from OpenRouter's list ([`super::catalog`]); the page draws only the controls
//! a model has, and sizes are worked out here.

use std::sync::OnceLock;

use anyhow::{anyhow, bail};
use serde::{Deserialize, Serialize};

use super::host::Api;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Tier {
    pub id: String,
    /// `side * side` is the most pixels a picture of this tier may have.
    #[serde(default)]
    pub side: u32,
    /// The longest a side may be; 0: no such limit.
    #[serde(default, skip_serializing)]
    pub edge: u32,
    /// A picture, in US dollars.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
    /// Only without reference pictures.
    #[serde(default)]
    pub text_only: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Refs {
    #[serde(default)]
    pub min: u32,
    pub max: u32,
    pub mb: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Caps {
    #[serde(default, skip_serializing)]
    pub(super) ids: Vec<String>,
    #[serde(default, skip_serializing)]
    pub(super) api: Api,
    /// False for a model Prism has no description of (the plain set).
    #[serde(default = "yes")]
    pub known: bool,
    pub tiers: Vec<Tier>,
    /// "tier" or "omit"; absent: a shape must be chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto: Option<String>,
    #[serde(default, skip_serializing)]
    pub(super) ratio_max: f64,
    /// The API takes the tier and the shape by name, not a size in pixels.
    #[serde(default, skip_serializing)]
    pub named: bool,
    /// "auto" is a shape the API knows by that name; else it is left out.
    #[serde(skip)]
    pub says_auto: bool,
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
    /// How much work to put into a picture, the first being the usual.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quality: Vec<String>,
    /// US dollars for a million tokens: words in, pictures in, pictures out.
    #[serde(default, skip_serializing)]
    pub usd_tokens: Option<[f64; 3]>,
}

fn yes() -> bool {
    true
}

const RATIOS: [&str; 9] = ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9", "9:21"];
/// The shapes the page can offer, in its order. (Narrower ones make cards too
/// small to use, odd ones like 9:19.5 only lengthen the list.)
const SHAPES: [&str; 15] = ["1:1", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "2:1", "1:2", "21:9", "9:21", "3:1", "1:3"];
/// Pictures of one request the page has room for.
pub(super) const MOST: u32 = 6;

/// Those of `have` the page offers.
pub(super) fn shapes<'a>(have: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let have: Vec<&str> = have.into_iter().collect();
    SHAPES.iter().filter(|s| have.contains(s)).map(|s| s.to_string()).collect()
}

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
            if m.ratios.is_empty() {
                m.ratios = RATIOS.iter().filter(|r| ratio(r).is_some_and(|v| v.max(1.0 / v) <= m.ratio_max)).map(|r| r.to_string()).collect();
            }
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

/// What `model` of this API takes, where the table has it.
pub(super) fn listed(api: Api, model: &str) -> Option<Caps> {
    let name = model.rsplit('/').next().unwrap_or(model).to_ascii_lowercase();
    table().iter().find(|c| c.api == api && c.ids.iter().any(|id| covers(id, &name))).cloned()
}

/// What `model` takes; the plain set when Prism has no description of it.
pub fn of(api: Api, model: &str) -> Caps {
    listed(api, model).unwrap_or_else(|| {
        let named = matches!(api, Api::Gemini | Api::OpenRouter);
        Caps {
            api,
            named,
            tiers: if named { vec![] } else { vec![Tier { id: "1K".into(), side: 1024, ..Default::default() }] },
            auto: named.then(|| "model".into()),
            ratio_max: 2.0,
            ratios: PLAIN.iter().map(|(r, _)| r.to_string()).collect(),
            count: if named { 1 } else { 4 },
            refs: Refs { min: 0, max: 1, mb: 10 },
            ..Default::default()
        }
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
    /// `None`: send no size. Where the API takes both by name, the tier's.
    pub fn size(&self, tier: &str, shape: &str, with_refs: bool) -> anyhow::Result<Option<String>> {
        if self.named {
            if shape == "auto" && self.auto.is_none() {
                bail!("this model needs an aspect ratio");
            }
            if shape != "auto" && !self.ratios.iter().any(|r| r == shape) {
                bail!("this model has no {shape} aspect ratio");
            }
            if self.tiers.is_empty() {
                return Ok(None);
            }
            return self.tiers.iter().find(|t| t.id == tier).map(|t| Some(t.id.clone())).ok_or_else(|| anyhow!("this model has no {tier} resolution"));
        }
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
        let long = r.max(1.0 / r).sqrt();
        let side = f64::from(t.side).min(if t.edge > 0 { f64::from(t.edge) / long } else { f64::MAX });
        let fit = |v: f64| ((v / 16.0 + 1e-6).floor() * 16.0) as u32;
        Ok(Some(format!("{}*{}", fit(side * r.sqrt()), fit(side / r.sqrt()))))
    }

    /// The tier and shape nearest to a size in pixels ("1280*720"), for callers
    /// that know only sizes.
    pub fn nearest(&self, size: &str) -> (String, String) {
        let want = size.split_once(['*', 'x']).and_then(|(w, h)| ratio(&format!("{w}:{h}")));
        let far = |r: &String| ratio(r).zip(want).map_or(f64::MAX, |(a, b)| (a / b).ln().abs());
        let shape = self.ratios.iter().min_by(|a, b| far(a).total_cmp(&far(b))).filter(|_| want.is_some()).cloned();
        let tier = self.tiers.iter().find(|t| t.id == "1K").or(self.tiers.first()).map(|t| t.id.clone());
        (tier.unwrap_or_default(), shape.unwrap_or_else(|| if self.auto.is_some() { "auto" } else { "1:1" }.into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_reads_and_covers_snapshots() {
        assert_eq!(of(Api::DashScope, "wan2.7-image-pro").refs.max, 9);
        assert_eq!(of(Api::DashScope, "wan2.7-image-pro-2026-05-01").tiers.len(), 3);
        assert_eq!(of(Api::DashScope, "wan2.7-image").tiers.len(), 2);
        assert_eq!(of(Api::DashScope, "Qwen/qwen-image-3.0-pro").negative, 500);
        // Another model that only starts alike isn't covered.
        assert!(!of(Api::DashScope, "wan2.7-image-proto").known);
        assert!(!of(Api::DashScope, "qwen-image-plus").known);
        for m in table() {
            assert!(m.count >= 1 && (m.named || !m.tiers.is_empty()) && m.ratios.contains(&"1:1".to_string()), "{:?}", m.ids);
        }
    }

    #[test]
    fn sizes_stay_within_the_tier_and_near_the_shape() {
        for m in table().iter().filter(|m| !m.named) {
            for t in &m.tiers {
                for r in &m.ratios {
                    let s = m.size(&t.id, r, false).unwrap().unwrap();
                    let (w, h) = s.split_once('*').map(|(w, h)| (w.parse::<u64>().unwrap(), h.parse::<u64>().unwrap())).unwrap();
                    assert!(w * h <= u64::from(t.side).pow(2), "{s} over {}", t.id);
                    // The documented floors: 768² (Wan), 512² (Qwen), 655,360 (OpenAI, whose sides end at 3840).
                    assert!(w * h >= if m.api == Api::OpenAi { 655_360 } else { 768 * 768 }, "{s} too small");
                    assert!(m.api != Api::OpenAi || w.max(h) <= 3840 && w * h <= 8_294_400 && w.max(h) <= 3 * w.min(h), "{s}");
                    let want = ratio(r).unwrap();
                    assert!((w as f64 / h as f64 / want - 1.0).abs() < 0.04, "{s} for {r}");
                }
            }
        }
        // wan2.6-t2i's narrow window: 1280² to 1440² pixels.
        let c = of(Api::DashScope, "wan2.6-t2i");
        for r in &c.ratios {
            let s = c.size("1K", r, false).unwrap().unwrap();
            let (w, h) = s.split_once('*').map(|(w, h)| (w.parse::<u64>().unwrap(), h.parse::<u64>().unwrap())).unwrap();
            assert!(w * h >= 1280 * 1280, "{s}");
        }
    }

    #[test]
    fn auto_and_text_only() {
        let c = of(Api::DashScope, "wan2.7-image-pro");
        assert_eq!(c.size("2K", "auto", true).unwrap().as_deref(), Some("2K"));
        assert_eq!(c.size("4K", "1:1", false).unwrap().as_deref(), Some("4096*4096"));
        assert!(c.size("4K", "auto", true).is_err());
        assert_eq!(of(Api::DashScope, "qwen-image-3.0").size("1K", "auto", false).unwrap(), None);
        // A model without a description: today's five sizes, a shape to choose.
        let u = of(Api::DashScope, "something-new");
        assert_eq!(u.size("1K", "16:9", false).unwrap().as_deref(), Some("1280*720"));
        assert!(u.size("1K", "auto", false).is_err() && u.size("2K", "1:1", false).is_err());
    }

    #[test]
    fn other_apis() {
        let c = of(Api::OpenAi, "gpt-image-2.6-flare");
        assert_eq!(c.size("4K", "16:9", false).unwrap().as_deref(), Some("3840*2160"));
        assert_eq!((c.size("2K", "auto", true).unwrap(), c.quality[0].as_str()), (None, "auto"));
        assert_eq!(of(Api::OpenAi, "gpt-image-2.5-sunburst-2026-09-08").tiers.len(), 2);
        // The same name at another provider says nothing.
        assert!(!of(Api::DashScope, "gpt-image-2.6-flare").known && !of(Api::OpenAi, "wan2.7-image").known);
        // By name: the tier and the shape go as they are.
        let c = of(Api::Gemini, "gemini-3-pro-image");
        assert_eq!(c.size("4K", "21:9", true).unwrap().as_deref(), Some("4K"));
        assert_eq!(c.size("1K", "auto", false).unwrap().as_deref(), Some("1K"));
        assert!(c.size("8K", "1:1", false).is_err() && c.size("1K", "9:21", false).is_err());
        assert_eq!(of(Api::Gemini, "gemini-9-image").size("", "3:4", false).unwrap(), None);
        // From a size in pixels.
        assert_eq!(c.nearest("1280*720"), ("1K".into(), "16:9".into()));
        assert_eq!(c.nearest("960x1280"), ("1K".into(), "3:4".into()));
        assert_eq!(c.nearest("?"), ("1K".into(), "auto".into()));
    }
}
