//! A port of the three functions of `node-diff3` 3.2.1 (`src/diff3.mjs`) the skill merge uses: `LCS` (Hunt and McIlroy), `diffIndices` and
//! `diff3MergeRegions`, folded into `diff3Merge`. The regions it picks decide the wire shape of `merge-preview` and `adopt`, so the algorithm is
//! kept step for step, including `slice` with a negative bound counting from the end.

use std::collections::HashMap;

struct Candidate {
    buffer1_index: i64,
    buffer2_index: i64,
    chain: Option<usize>,
}

/// The index of the last candidate of the longest common subsequence in `arena`; walking `chain` from it reaches the sentinel at 0.
fn lcs(buffer1: &[String], buffer2: &[String], arena: &mut Vec<Candidate>) -> usize {
    let mut classes: HashMap<&str, Vec<i64>> = HashMap::new();
    for (j, item) in buffer2.iter().enumerate() {
        classes.entry(item.as_str()).or_default().push(j as i64);
    }
    arena.push(Candidate { buffer1_index: -1, buffer2_index: -1, chain: None });
    let mut candidates: Vec<usize> = vec![0];
    for (i, item) in buffer1.iter().enumerate() {
        let none = Vec::new();
        let indices = classes.get(item.as_str()).unwrap_or(&none);
        let mut r = 0usize;
        let mut c = candidates[0];
        for &j in indices {
            let mut s = r;
            while s < candidates.len() {
                let here = arena[candidates[s]].buffer2_index < j;
                if here && (s == candidates.len() - 1 || arena[candidates[s + 1]].buffer2_index > j) {
                    break;
                }
                s += 1;
            }
            if s < candidates.len() {
                arena.push(Candidate { buffer1_index: i as i64, buffer2_index: j, chain: Some(candidates[s]) });
                let new = arena.len() - 1;
                if r == candidates.len() {
                    candidates.push(c);
                } else {
                    candidates[r] = c;
                }
                r = s + 1;
                c = new;
                if r == candidates.len() {
                    break;
                }
            }
        }
        if r == candidates.len() {
            candidates.push(c);
        } else {
            candidates[r] = c;
        }
    }
    candidates[candidates.len() - 1]
}

/// One mismatched chunk: `o_len` lines of the original at `o_start` became `ab_len` lines of the other buffer at `ab_start`.
#[derive(Clone, Copy)]
struct Hunk {
    from_a: bool,
    o_start: i64,
    o_len: i64,
    ab_start: i64,
    ab_len: i64,
}

fn diff_indices(buffer1: &[String], buffer2: &[String], from_a: bool) -> Vec<Hunk> {
    let mut arena = Vec::new();
    let head = lcs(buffer1, buffer2, &mut arena);
    let (mut tail1, mut tail2) = (buffer1.len() as i64, buffer2.len() as i64);
    let mut out = Vec::new();
    let mut at = Some(head);
    while let Some(i) = at {
        let c = &arena[i];
        let (m1, m2) = (tail1 - c.buffer1_index - 1, tail2 - c.buffer2_index - 1);
        tail1 = c.buffer1_index;
        tail2 = c.buffer2_index;
        if m1 != 0 || m2 != 0 {
            out.push(Hunk { from_a, o_start: tail1 + 1, o_len: m1, ab_start: tail2 + 1, ab_len: m2 });
        }
        at = c.chain;
    }
    out.reverse();
    out
}

/// `Array.prototype.slice`: a negative bound counts from the end, both clamp.
fn js_slice(v: &[String], start: i64, end: i64) -> Vec<String> {
    let len = v.len() as i64;
    let bound = |x: i64| if x < 0 { (len + x).max(0) } else { x.min(len) };
    let (s, e) = (bound(start), bound(end));
    if s >= e {
        return Vec::new();
    }
    v[s as usize..e as usize].to_vec()
}

enum Region {
    Stable(Vec<String>),
    Unstable { a: Vec<String>, o: Vec<String>, b: Vec<String> },
}

fn merge_regions(a: &[String], o: &[String], b: &[String]) -> Vec<Region> {
    let mut hunks = diff_indices(o, a, true);
    hunks.extend(diff_indices(o, b, false));
    hunks.sort_by_key(|h| h.o_start);
    let mut hunks = std::collections::VecDeque::from(hunks);
    let mut results = Vec::new();
    let mut curr = 0i64;
    let advance_to = |end: i64, curr: &mut i64, results: &mut Vec<Region>| {
        if end > *curr {
            results.push(Region::Stable(js_slice(o, *curr, end)));
            *curr = end;
        }
    };
    while let Some(first) = hunks.pop_front() {
        let region_start = first.o_start;
        let mut region_end = first.o_start + first.o_len;
        let mut region_hunks = vec![first];
        advance_to(region_start, &mut curr, &mut results);
        while let Some(next) = hunks.front().copied() {
            if next.o_start > region_end {
                break;
            }
            region_end = region_end.max(next.o_start + next.o_len);
            region_hunks.push(next);
            hunks.pop_front();
        }
        if region_hunks.len() == 1 {
            if first.ab_len > 0 {
                let buffer = if first.from_a { a } else { b };
                results.push(Region::Stable(js_slice(buffer, first.ab_start, first.ab_start + first.ab_len)));
            }
        } else {
            let mut bounds_a = [a.len() as i64, -1, o.len() as i64, -1];
            let mut bounds_b = [b.len() as i64, -1, o.len() as i64, -1];
            for h in &region_hunks {
                let bounds = if h.from_a { &mut bounds_a } else { &mut bounds_b };
                bounds[0] = bounds[0].min(h.ab_start);
                bounds[1] = bounds[1].max(h.ab_start + h.ab_len);
                bounds[2] = bounds[2].min(h.o_start);
                bounds[3] = bounds[3].max(h.o_start + h.o_len);
            }
            let a_start = bounds_a[0] + (region_start - bounds_a[2]);
            let a_end = bounds_a[1] + (region_end - bounds_a[3]);
            let b_start = bounds_b[0] + (region_start - bounds_b[2]);
            let b_end = bounds_b[1] + (region_end - bounds_b[3]);
            results.push(Region::Unstable {
                a: js_slice(a, a_start, a_end),
                o: js_slice(o, region_start, region_end),
                b: js_slice(b, b_start, b_end),
            });
        }
        curr = region_end;
    }
    advance_to(o.len() as i64, &mut curr, &mut results);
    results
}

/// One block of a merge: lines both sides agree on, or one conflicting hunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Merged {
    Ok(Vec<String>),
    Conflict { a: Vec<String>, o: Vec<String>, b: Vec<String> },
}

/// `diff3Merge(a, o, b, { excludeFalseConflicts: true })` over line arrays: `a` and `b` both derive from `o`.
pub fn diff3_merge(a: &[String], o: &[String], b: &[String]) -> Vec<Merged> {
    let mut out = Vec::new();
    let mut ok: Vec<String> = Vec::new();
    for region in merge_regions(a, o, b) {
        match region {
            Region::Stable(lines) => ok.extend(lines),
            Region::Unstable { a, b, .. } if a == b => ok.extend(a),
            Region::Unstable { a, o, b } => {
                if !ok.is_empty() {
                    out.push(Merged::Ok(std::mem::take(&mut ok)));
                }
                out.push(Merged::Conflict { a, o, b });
            }
        }
    }
    if !ok.is_empty() {
        out.push(Merged::Ok(ok));
    }
    out
}

#[cfg(test)]
mod tests;
