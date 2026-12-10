//! 断片のタイトル。Git のコミットメッセージと同じく、本文の 1 行目（空行は飛ばす）をタイトルとして扱う。

const MAX_TITLE: usize = 40;

pub fn title_from_body(body: &str) -> String {
    let first = body.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    let line: String = first
        .trim()
        .trim_start_matches(['#', '-', '*', ' '])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if line.is_empty() {
        return "無題".to_string();
    }
    if line.chars().count() > MAX_TITLE {
        let mut s: String = line.chars().take(MAX_TITLE).collect();
        s.push('…');
        s
    } else {
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles() {
        assert_eq!(title_from_body("\n\n## 決済の  リトライ\n詳細"), "決済の リトライ");
        assert_eq!(title_from_body("- 箇条書き"), "箇条書き");
        assert_eq!(title_from_body(""), "無題");
        assert_eq!(title_from_body("  \n "), "無題");
        assert_eq!(title_from_body("#"), "無題");
        let long = "あ".repeat(50);
        assert_eq!(title_from_body(&long).chars().count(), MAX_TITLE + 1);
    }
}
