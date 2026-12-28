//! Where each note stands in the picture of all links.
//!
//! Notes that are linked pull each other near, all notes push each other
//! apart, and each top folder has a place of its own from left to right. The
//! same notes and links always give the same picture. Places are kept
//! (`$PRISM_HOME/docs-graph.json`): a note that was there stays where it was,
//! and only new ones look for a place.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::index::Graph;

type Point = [f32; 2];

/// The room one note has on average.
const ROOM: f32 = 74.0;
/// How long a link would like to be.
const LINK: f32 = 58.0;
const PUSH: f32 = 420.0;
/// A group of notes this far away, against its size, counts as one.
const FAR: f32 = 0.9;
const STEPS: usize = 300;
const STEPS_NEW: usize = 90;

#[derive(Debug, Default, Serialize, Deserialize)]
struct Kept {
    folder: PathBuf,
    places: BTreeMap<String, Point>,
}

impl Kept {
    fn load(home: &Path, root: &Path) -> Option<Kept> {
        let text = std::fs::read(home.join("docs-graph.json")).ok()?;
        serde_json::from_slice::<Kept>(&text).ok().filter(|k| k.folder == root)
    }

    /// Not kept is not lost: it is worked out again the next time.
    fn save(&self, home: &Path) {
        let tmp = home.join("docs-graph.json.tmp");
        if let Ok(text) = serde_json::to_vec(self) {
            let _ = std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, home.join("docs-graph.json")));
        }
    }
}

/// The folder at the top that a note is in; none for one in no folder.
fn top(folder: &str) -> &str {
    folder.split('/').next().unwrap_or("")
}

/// The place of every node of `g`, the notes in `root`. `order`: the top
/// folders from left to right; `again`: forget the places of before.
pub fn places(home: &Path, root: &Path, g: &Graph, order: &[String], again: bool) -> Vec<Point> {
    let kept = Kept::load(home, root).filter(|_| !again).unwrap_or_default();
    let known: Vec<Option<Point>> = g.nodes.iter().map(|n| kept.places.get(&n.path).copied().filter(|p| p[0].is_finite() && p[1].is_finite())).collect();
    let new = known.iter().filter(|k| k.is_none()).count();
    if new == 0 && known.len() == kept.places.len() {
        return known.into_iter().flatten().collect();
    }
    // Many new ones, as when a folder is filled: a picture made whole reads better.
    let all_new = new > 12 && new * 3 > known.len();
    let at = lay_out(g, order, if all_new { vec![None; known.len()] } else { known });
    Kept { folder: root.to_path_buf(), places: g.nodes.iter().map(|n| n.path.clone()).zip(at.iter().copied()).collect() }.save(home);
    at
}

/// A note or folder has another path now: it keeps its place in the picture.
pub fn moved(home: &Path, root: &Path, from: &str, to: &str) {
    let Some(mut kept) = Kept::load(home, root) else { return };
    let inside = format!("{from}/");
    let old: Vec<String> = kept.places.keys().filter(|p| *p == from || p.starts_with(&inside)).cloned().collect();
    if old.is_empty() {
        return;
    }
    for path in old {
        if let Some(at) = kept.places.remove(&path) {
            kept.places.insert(format!("{to}{}", &path[from.len()..]), at);
        }
    }
    kept.save(home);
}

/// Two numbers from -1 to 1 that belong to a path.
fn chance(path: &str) -> Point {
    let h = path.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3));
    let h = h ^ (h >> 29);
    let one = |v: u64| (v & 0xffff) as f32 / 32767.5 - 1.0;
    [one(h >> 8), one(h >> 32)]
}

fn lay_out(g: &Graph, order: &[String], known: Vec<Option<Point>>) -> Vec<Point> {
    let n = g.nodes.len();
    if n == 0 {
        return Vec::new();
    }
    let width = ROOM * (n as f32 * 2.4).sqrt();
    // A folder's part of the width goes by its notes, but a small one still has some.
    let mut folders: Vec<(&str, f32)> = order.iter().map(|f| (f.as_str(), 0.0)).collect();
    let mut of: HashMap<&str, usize> = folders.iter().enumerate().map(|(i, f)| (f.0, i)).collect();
    let mine: Vec<usize> = g.nodes.iter().map(|node| {
        let t = top(&node.folder);
        let i = *of.entry(t).or_insert_with(|| {
            folders.push((t, 0.0));
            folders.len() - 1
        });
        folders[i].1 += 1.0;
        i
    }).collect();
    let share = |count: f32| count.sqrt();
    let sum: f32 = folders.iter().map(|f| share(f.1)).sum();
    let mut left = -width / 2.0;
    let centre: Vec<(f32, f32)> = folders.iter().map(|f| {
        let w = width * share(f.1) / sum;
        left += w;
        (left - w / 2.0, w)
    }).collect();

    let mut near = vec![Vec::new(); n];
    for e in &g.edges {
        near[e.from].push(e.to);
        near[e.to].push(e.from);
    }
    let whole = known.iter().all(Option::is_none);
    let mut at: Vec<Point> = (0..n).map(|i| {
        let [a, b] = chance(&g.nodes[i].path);
        let friends: Vec<Point> = near[i].iter().filter_map(|&j| known[j]).collect();
        match known[i] {
            Some(p) => p,
            None if !friends.is_empty() => {
                let k = friends.len() as f32;
                [friends.iter().map(|p| p[0]).sum::<f32>() / k + a * LINK, friends.iter().map(|p| p[1]).sum::<f32>() / k + b * LINK]
            }
            None => {
                let (x, w) = centre[mine[i]];
                [x + a * w / 2.0, b * width / 4.0]
            }
        }
    }).collect();

    let mut speed = vec![[0.0f32; 2]; n];
    let steps = if whole { STEPS } else { STEPS_NEW };
    let cool = 1.0 - 0.001f32.powf(1.0 / steps as f32);
    let mut heat = 1.0f32;
    for _ in 0..steps {
        heat *= 1.0 - cool;
        for e in &g.edges {
            let (a, b) = (e.from, e.to);
            let (dx, dy) = (at[b][0] + speed[b][0] - at[a][0] - speed[a][0], at[b][1] + speed[b][1] - at[a][1] - speed[a][1]);
            let d = (dx * dx + dy * dy).sqrt().max(0.1);
            let (da, db) = (near[a].len() as f32, near[b].len() as f32);
            // Links to another folder may be long: they must not mix the folders up.
            let same = mine[a] == mine[b];
            let pull = (d - LINK) / d * heat / da.min(db) * if same { 0.9 } else { 0.22 };
            let to_b = da / (da + db);
            speed[b][0] -= dx * pull * to_b;
            speed[b][1] -= dy * pull * to_b;
            speed[a][0] += dx * pull * (1.0 - to_b);
            speed[a][1] += dy * pull * (1.0 - to_b);
        }
        let tree = Tree::of(&at);
        for i in 0..n {
            if known[i].is_some() {
                continue;
            }
            let [px, py] = tree.push_on(at[i]);
            let alone = near[i].is_empty();
            // Nothing holds a note without links: it is kept from drifting far.
            let (home_x, home_y) = if alone { (0.11, 0.1) } else { (0.055, 0.06) };
            speed[i][0] += px * PUSH * heat + (centre[mine[i]].0 - at[i][0]) * home_x * heat;
            speed[i][1] += py * PUSH * heat - at[i][1] * home_y * heat;
            for k in 0..2 {
                speed[i][k] = (speed[i][k] * 0.6).clamp(-width, width);
                at[i][k] += speed[i][k];
            }
        }
    }
    at.iter().map(|p| [(p[0] * 10.0).round() / 10.0, (p[1] * 10.0).round() / 10.0]).collect()
}

/// The points in squares in squares, so that far ones are met together.
struct Tree {
    boxes: Vec<Square>,
}

#[derive(Clone, Copy, Default)]
struct Square {
    size: f32,
    /// Where its points are on average, and how many they are.
    at: Point,
    count: f32,
    /// Its four quarters, places in [`Tree::boxes`]; 0: none.
    parts: [u32; 4],
    split: bool,
}

impl Tree {
    fn of(points: &[Point]) -> Tree {
        let (mut lo, mut hi) = ([f32::MAX; 2], [f32::MIN; 2]);
        for p in points {
            for k in 0..2 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
        let size = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(1.0) * 1.001;
        let mut tree = Tree { boxes: Vec::with_capacity(points.len() * 2) };
        tree.boxes.push(Square { size, ..Default::default() });
        points.iter().for_each(|&p| tree.add(p, lo));
        tree
    }

    fn add(&mut self, p: Point, mut corner: Point) {
        let mut b = 0;
        let mut size = self.boxes[0].size;
        loop {
            let old = self.boxes[b];
            let count = old.count + 1.0;
            self.boxes[b].count = count;
            self.boxes[b].at = [old.at[0] + (p[0] - old.at[0]) / count, old.at[1] + (p[1] - old.at[1]) / count];
            if old.count == 0.0 || (!old.split && size < 0.01) {
                return;
            }
            let half = size / 2.0;
            let quarter = |q: Point| (q[0] >= corner[0] + half) as usize + 2 * (q[1] >= corner[1] + half) as usize;
            if !old.split {
                // The points that were here alone go one square further in.
                self.boxes[b].split = true;
                let part = quarter(old.at);
                self.boxes[b].parts[part] = self.boxes.len() as u32;
                self.boxes.push(Square { size: half, at: old.at, count: old.count, ..Default::default() });
            }
            let part = quarter(p);
            if self.boxes[b].parts[part] == 0 {
                self.boxes[b].parts[part] = self.boxes.len() as u32;
                self.boxes.push(Square { size: half, ..Default::default() });
            }
            b = self.boxes[b].parts[part] as usize;
            corner = [corner[0] + if part & 1 == 1 { half } else { 0.0 }, corner[1] + if part & 2 == 2 { half } else { 0.0 }];
            size = half;
        }
    }

    /// How all points push one at `p`, which may be one of them.
    fn push_on(&self, p: Point) -> Point {
        let mut out = [0.0; 2];
        let mut stack = vec![0u32];
        while let Some(b) = stack.pop() {
            let s = &self.boxes[b as usize];
            let (dx, dy) = (p[0] - s.at[0], p[1] - s.at[1]);
            let d2 = dx * dx + dy * dy;
            if s.split && s.size * s.size > FAR * FAR * d2 {
                stack.extend(s.parts.iter().filter(|&&x| x != 0));
            } else if d2 > 1e-6 {
                let k = s.count / d2.max(30.0);
                out[0] += dx * k;
                out[1] += dy * k;
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Index;

    fn notes(list: &[(String, String)]) -> Graph {
        Index::of(list).graph()
    }

    /// Two folders of notes, each linked to the one before, and some alone.
    fn two(n: usize) -> Vec<(String, String)> {
        let of = |f: &str, i: usize| (format!("{f}/{f}{i}.md"), if !i.is_multiple_of(5) { format!("[[{f}{}]]", i - 1) } else { String::new() });
        (0..n).map(|i| of("左", i)).chain((0..n).map(|i| of("右", i))).collect()
    }

    fn apart(at: &[Point]) -> f32 {
        let mut least = f32::MAX;
        for (i, a) in at.iter().enumerate() {
            for b in &at[..i] {
                least = least.min((a[0] - b[0]).hypot(a[1] - b[1]));
            }
        }
        least
    }

    #[test]
    fn folders_stand_side_by_side_and_no_note_on_another() {
        let g = notes(&two(30));
        let order = ["左".to_string(), "右".to_string()];
        let at = lay_out(&g, &order, vec![None; 60]);
        assert_eq!(at, lay_out(&g, &order, vec![None; 60]), "the same every time");
        assert!(apart(&at) > 12.0, "{}", apart(&at));
        let mid = |f: &str| {
            let xs: Vec<f32> = g.nodes.iter().zip(&at).filter(|(n, _)| n.folder == f).map(|(_, p)| p[0]).collect();
            xs.iter().sum::<f32>() / xs.len() as f32
        };
        assert!(mid("左") < mid("右"));
        let linked: Vec<f32> = g.edges.iter().map(|e| (at[e.from][0] - at[e.to][0]).hypot(at[e.from][1] - at[e.to][1])).collect();
        assert!(linked.iter().sum::<f32>() / (linked.len() as f32) < 130.0, "linked notes are near each other");
    }

    #[test]
    fn a_new_note_moves_no_other() {
        let d = tempfile::tempdir().unwrap();
        let (root, order) = (Path::new("/notes"), ["左".to_string(), "右".to_string()]);
        let mut list = two(12);
        let first = places(d.path(), root, &notes(&list), &order, false);
        list.push(("左/新.md".into(), "[[左3]]".into()));
        let g = notes(&list);
        let then = places(d.path(), root, &g, &order, false);
        let new = g.nodes.iter().position(|n| n.path == "左/新.md").unwrap();
        let old: Vec<Point> = then.iter().enumerate().filter(|(i, _)| *i != new).map(|(_, p)| *p).collect();
        assert_eq!(first, old);
        let friend = then[g.nodes.iter().position(|n| n.path == "左/左3.md").unwrap()];
        assert!((then[new][0] - friend[0]).hypot(then[new][1] - friend[1]) < 220.0);
        assert!(apart(&then) > 8.0);
        assert_eq!(then, places(d.path(), root, &g, &order, false), "kept");
        // Gone notes are forgotten, another folder starts afresh.
        list.pop();
        assert_eq!(first, places(d.path(), root, &notes(&list), &order, false));
        assert_eq!(first, places(d.path(), Path::new("/other"), &notes(&list), &order, false), "nothing by chance");
    }

    #[test]
    fn a_moved_folder_keeps_its_places() {
        let d = tempfile::tempdir().unwrap();
        let (root, order) = (Path::new("/notes"), ["左".to_string(), "右".to_string()]);
        let list = two(12);
        let first = places(d.path(), root, &notes(&list), &order, false);
        moved(d.path(), Path::new("/other"), "左", "別的");
        moved(d.path(), root, "左", "右/左");
        let then: Vec<_> = list.iter().map(|(p, t)| (p.strip_prefix("左/").map_or(p.clone(), |x| format!("右/左/{x}")), t.clone())).collect();
        let (old, new) = (notes(&list), notes(&then));
        let at = places(d.path(), root, &new, &order, false);
        for (i, n) in old.nodes.iter().enumerate() {
            let j = new.nodes.iter().position(|m| m.title == n.title).unwrap();
            assert_eq!(first[i], at[j], "{}", n.path);
        }
    }

    #[test]
    fn odd_folders() {
        let d = tempfile::tempdir().unwrap();
        let go = |list: &[(String, String)]| places(d.path(), Path::new("/n"), &notes(list), &[], true);
        assert!(go(&[]).is_empty());
        assert!(go(&[("a.md".into(), "[[a]] [[b]]".into())]).iter().flatten().all(|v| v.is_finite()));
        std::fs::write(d.path().join("docs-graph.json"), "{\"folder\":\"/n\",\"places\":{\"a.md\":[1e40,0]}}").unwrap();
        let g = notes(&[("a.md".into(), String::new())]);
        assert!(places(d.path(), Path::new("/n"), &g, &[], false)[0][0].is_finite());
        // Points on one spot must not end in squares without end.
        assert!(Tree::of(&[[5.0, 5.0]; 40]).push_on([6.0, 5.0])[0] > 0.0);
    }
}
