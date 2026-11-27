//! 小さな曖昧一致。クエリの文字が順番どおりに現れれば一致とし、
//! 連続一致・区切り直後・先頭での一致に加点する。大文字小文字は区別しない。

/// 一致すればスコアと、一致した文字の位置（文字単位）を返す。
pub fn fuzzy_match(query: &str, text: &str) -> Option<(i32, Vec<usize>)> {
    let q: Vec<char> = query.chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect();
    if q.is_empty() {
        return Some((0, vec![]));
    }
    let t: Vec<char> = text.chars().collect();
    let tl: Vec<char> = t.iter().map(|c| c.to_lowercase().next().unwrap_or(*c)).collect();

    // 後ろから貪欲に詰めて、できるだけ後ろ（ファイル名側）で一致させる
    let mut positions = vec![0usize; q.len()];
    let mut qi = q.len();
    let mut ti = tl.len();
    while qi > 0 && ti > 0 {
        ti -= 1;
        if tl[ti] == q[qi - 1] {
            qi -= 1;
            positions[qi] = ti;
        }
    }
    if qi > 0 {
        return None;
    }
    // 位置を前に詰め直して連続一致を増やす
    for i in (0..q.len().saturating_sub(1)).rev() {
        let next = positions[i + 1];
        if next > 0 && positions[i] < next - 1 && tl[next - 1] == q[i] {
            positions[i] = next - 1;
        }
    }

    let mut score = 0i32;
    for (i, &p) in positions.iter().enumerate() {
        score += 10;
        if i > 0 && positions[i - 1] + 1 == p {
            score += 15;
        }
        if p == 0 {
            score += 20;
        } else if matches!(t[p - 1], '/' | '\\' | '-' | '_' | '.' | ' ') {
            score += 12;
        } else if t[p].is_uppercase() && t[p - 1].is_lowercase() {
            score += 8;
        }
    }
    let span = positions.last().unwrap() - positions[0] + 1;
    score -= (span - q.len()) as i32;
    score -= (t.len() as i32) / 16;
    Some((score, positions))
}

/// 全ての語が含まれるか（大文字小文字は区別しない）。一致範囲（文字単位）を返す。
pub fn substring_terms(query: &str, text: &str) -> Option<Vec<[usize; 2]>> {
    let lower = text.to_lowercase();
    // to_lowercase で長さが変わる文字があると位置がずれるので、その場合は範囲なしで判定だけ行う
    let same_len = lower.chars().count() == text.chars().count();
    let mut ranges = vec![];
    for term in query.split_whitespace() {
        let term = term.to_lowercase();
        let byte = lower.find(&term)?;
        if same_len {
            let start = lower[..byte].chars().count();
            ranges.push([start, start + term.chars().count()]);
        }
    }
    ranges.sort();
    Some(ranges)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_basename_and_contiguous() {
        let (a, _) = fuzzy_match("auth", "src/lib/auth.ts").unwrap();
        let (b, _) = fuzzy_match("auth", "src/a/u/t/h.ts").unwrap();
        assert!(a > b);
        assert!(fuzzy_match("xyz", "src/lib/auth.ts").is_none());
        let (_, pos) = fuzzy_match("auth", "src/lib/auth.ts").unwrap();
        assert_eq!(pos, vec![8, 9, 10, 11]);
    }

    #[test]
    fn substring_terms_all_required() {
        assert_eq!(substring_terms("リトライ", "fetch ラッパーにリトライを追加"), Some(vec![[11, 15]]));
        assert!(substring_terms("リトライ 冪等", "リトライを追加").is_none());
        assert_eq!(substring_terms("FETCH", "fetch x"), Some(vec![[0, 5]]));
    }
}
