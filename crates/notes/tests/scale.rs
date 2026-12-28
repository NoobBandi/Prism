//! How long the index takes with many notes, and how much memory. Prints only:
//! `cargo test --release -p prism-notes --test scale -- --ignored --nocapture`

use std::alloc::{GlobalAlloc, Layout, System};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use prism_notes::index::Index;

/// Counts the bytes in use.
struct Counting;
static USED: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        USED.fetch_add(l.size(), Ordering::Relaxed);
        System.alloc(l)
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        USED.fetch_sub(l.size(), Ordering::Relaxed);
        System.dealloc(p, l)
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

const WORDS: &str = "今天 整理 開店 計畫 菜單 設計 成本 每一杯 都要 重新 計算 豆子 供應商 價格 上漲 淺焙 手沖 拿鐵 客人 試喝 之後 覺得 太酸 改用 中焙 比較 順口 店面 租金 合約 裝潢 還沒 決定 朋友 建議 先做 外帶 觀察 三個月 書裡 提到 習慣 需要 環境 支持 所以 筆記 放在 桌上 每天 早上 翻一次 Latte Art Espresso 92°C 1:15 V60 meeting budget 2026";
const FOLDERS: [&str; 6] = ["", "開店計畫", "咖啡筆記", "讀書筆記", "每日", "咖啡筆記/產地"];

/// `n` notes of some 700 characters, with 5 links each. Returns the text's bytes.
fn make(root: &Path, n: usize) -> usize {
    let words: Vec<&str> = WORDS.split(' ').collect();
    let mut seed = 5u64;
    let mut rnd = |n: usize| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) as usize % n
    };
    let name = |i: usize| format!("{}{} {i}", words[i % 50], words[i / 50 % 50]);
    FOLDERS.iter().for_each(|f| std::fs::create_dir_all(root.join(f)).unwrap());
    let mut size = 0;
    for i in 0..n {
        let mut t = format!("---\ntags: [{}]\naliases: [別名{i}]\n---\n# {}\n\n", words[i % 40], name(i));
        let to = rnd(n);
        for p in 0..6 {
            for w in 0..50 {
                t.push_str(words[rnd(words.len())]);
                if w % 9 == 8 {
                    t.push('，');
                }
            }
            match p {
                0 => t.push_str(&format!("[[{}|看這裡]] 和 [[{}/{}]]", name(rnd(n)), FOLDERS[to % 6], name(to))),
                1 => t.push_str(&format!("[[別名{}]]、`[[code]]` #{}", rnd(n), words[rnd(40)])),
                2 => t.push_str(&format!("[連結](<{}.md>)，[[還沒寫 {}]]", name(rnd(n)), rnd(300))),
                _ => {}
            }
            t.push_str("。\n\n");
        }
        size += t.len();
        std::fs::write(root.join(FOLDERS[i % FOLDERS.len()]).join(format!("{}.md", name(i))), t).unwrap();
    }
    size
}

/// The middle one of seven runs.
fn time<T>(mut f: impl FnMut() -> T) -> Duration {
    let mut all: Vec<Duration> = (0..7)
        .map(|_| {
            let t = Instant::now();
            std::hint::black_box(f());
            t.elapsed()
        })
        .collect();
    all.sort();
    all[3]
}

#[test]
#[ignore]
fn scale() {
    for n in [1_000, 10_000] {
        let d = tempfile::tempdir().unwrap();
        let size = make(d.path(), n);
        let used = USED.load(Ordering::Relaxed);
        let mut ix = Index::new();
        let t = Instant::now();
        let r = ix.refresh(d.path());
        println!("\n{n} notes, {:.1} MB of text", size as f64 / 1e6);
        println!("  build             {:?}", t.elapsed());
        println!("  memory            {:.1} MB", (USED.load(Ordering::Relaxed) - used) as f64 / 1e6);
        assert_eq!((r.notes, r.read), (n, n));
        println!("  again, building   {:?}", time(|| Index::new().refresh(d.path())));
        println!("  nothing changed   {:?}", time(|| assert!(!ix.refresh(d.path()).changed)));
        let some = ix.list()[n / 2].path.clone();
        let mut k = 0;
        println!("  one note changed  {:?}", time(|| {
            k += 1;
            std::fs::write(d.path().join(&some), format!("[[x]]{}", "字".repeat(k))).unwrap();
            assert_eq!(ix.refresh(d.path()).read, 1);
        }));
        let mut k = 0;
        println!("  one note added    {:?}", time(|| {
            k += 1;
            std::fs::write(d.path().join(format!("新 {k}.md")), "[[x]]").unwrap();
            assert_eq!(ix.refresh(d.path()).read, 1);
        }));
        for q in ["菜單", "豆", "latte", "e", "菜單 espresso 每天", "沒有這個詞", "nothing here", "別名77"] {
            println!("  search {q:?}: {:?}, {} found", time(|| ix.search(q, 50)), ix.search(q, usize::MAX).len());
        }
        println!("  backlinks         {:?}", time(|| ix.backlinks(&some)));
        println!("  unlinked          {:?}", time(|| ix.unlinked(&some, 100)));
        println!("  graph             {:?}", time(|| ix.graph()));
        let g = ix.graph();
        let home = tempfile::tempdir().unwrap();
        println!("  places            {:?}", time(|| prism_notes::layout::places(home.path(), d.path(), &g, &[], true)));
        println!("  places, kept      {:?}", time(|| prism_notes::layout::places(home.path(), d.path(), &g, &[], false)));
        println!("  list, tags        {:?}, {:?}", time(|| ix.list()), time(|| ix.tags()));
        println!("  rename a note     {:?}", time(|| ix.rename_edits(&some, "x.md")));
        println!("  move a folder     {:?}, {} notes to change", time(|| ix.rename_edits("咖啡筆記", "二/咖啡")), ix.rename_edits("咖啡筆記", "二/咖啡").len());
    }
}
