//! 小窓を呼び出し元の入力欄のそばに、ポップオーバーのように出すための位置の計算。
//!
//! 座標はすべて画面の物理ピクセル（仮想スクリーン座標。左や上のモニターでは負にもなる）。

use serde::{Deserialize, Serialize};

/// 画面上の矩形。`right` と `bottom` は含まない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self { left, top, right, bottom }
    }

    pub fn from_pos_size(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self::new(x, y, x + width, y + height)
    }

    pub fn width(&self) -> i32 {
        self.right - self.left
    }

    pub fn height(&self) -> i32 {
        self.bottom - self.top
    }

    pub fn center(&self) -> (i32, i32) {
        (self.left + self.width() / 2, self.top + self.height() / 2)
    }

    /// 四方に `d` だけ広げる。
    pub fn inflate(&self, d: i32) -> Self {
        Self::new(self.left - d, self.top - d, self.right + d, self.bottom + d)
    }

    /// 重なりがあるか（幅 0 のキャレットも扱えるよう、辺が接するだけでも重なりとみなす）。
    pub fn touches(&self, other: &Rect) -> bool {
        self.left <= other.right && other.left <= self.right && self.top <= other.bottom && other.top <= self.bottom
    }
}

/// 呼び出し元の入力欄の手がかり。取れなかったものは `None`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CallerAnchor {
    /// フォーカスのある入力欄（UI Automation のフォーカス要素の外枠）
    pub field: Option<Rect>,
    /// キャレット（幅 0〜数 px、高さは行の高さ）
    pub caret: Option<Rect>,
    /// 呼び出し元のウィンドウ
    pub window: Option<Rect>,
}

impl CallerAnchor {
    /// 当てにならない値を落とす。
    /// - 大きさのない入力欄、高さのないキャレット
    /// - 呼び出し元のウィンドウと重ならないもの（別のウィンドウの要素、画面外の値）
    /// - 入力欄の外にあるキャレット（隠しキャレットを (0, 0) に置くアプリがある）
    pub fn sanitized(&self) -> Self {
        let window = self.window.filter(|w| w.width() > 0 && w.height() > 0);
        let in_window = |r: &Rect| window.is_none_or(|w| w.touches(r));
        let field = self.field.filter(|f| f.width() > 0 && f.height() > 0 && in_window(f));
        let caret = self
            .caret
            .filter(|c| c.width() >= 0 && c.height() > 0 && in_window(c))
            .filter(|c| field.is_none_or(|f| f.inflate(4).touches(c)));
        Self { field, caret, window }
    }

    /// モニターを選ぶための点。キャレット、入力欄、ウィンドウの順に見る。
    pub fn focus_point(&self) -> Option<(i32, i32)> {
        self.caret.or(self.field).or(self.window).map(|r| r.center())
    }
}

/// 小窓を置く矩形を決める。
///
/// - 入力欄が小さい（チャットの入力欄など）ときは、入力欄を隠さないよう、その下か上に出す。
///   左端は入力欄にそろえる。
/// - 入力欄が大きい（ターミナルやエディタの全体がフォーカス要素になっている）ときは、
///   キャレットのある行を隠さないよう、その下か上に出す。左端はキャレットにそろえる。
/// - 下に収まれば下、だめなら上。どちらにも収まらなければ広い方に、最小の高さまで縮めて出す。
/// - 位置の手がかりがウィンドウしかなければ、その中央に出す。
/// - どれも画面（`work`：モニターのタスクバーを除いた領域）からはみ出さないように寄せる。
///
/// `size` は出したい大きさ、`min_size` はそれ以上縮めない大きさ、`gap` は入力欄との間隔。
/// 手がかりが何もなければ `None`（今の位置のまま出す）。
pub fn place_popover(
    anchor: &CallerAnchor,
    work: Rect,
    size: (i32, i32),
    min_size: (i32, i32),
    gap: i32,
) -> Option<Rect> {
    let anchor = anchor.sanitized();
    let width = size.0.min(work.width()).max(1);
    let min_height = min_size.1.min(size.1);

    // 隠したくない矩形と、左端をそろえる位置
    let avoid = match (anchor.field, anchor.caret) {
        (Some(f), _) if f.height() * 3 <= work.height() => Some((f, f.left)),
        (_, Some(c)) => Some((c, c.left)),
        _ => None,
    };

    let Some((avoid, align_x)) = avoid else {
        // 隠したくないものが分からない：入力欄（大きいもの）かウィンドウの中央
        let base = anchor.field.or(anchor.window)?;
        let height = size.1.min(work.height()).max(1);
        let (cx, cy) = base.center();
        let left = clamp(cx - width / 2, work.left, work.right - width);
        let top = clamp(cy - height / 2, work.top, work.bottom - height);
        return Some(Rect::from_pos_size(left, top, width, height));
    };

    let below = work.bottom - (avoid.bottom + gap);
    let above = (avoid.top - gap) - work.top;
    let (top, height) = if size.1 <= below {
        (avoid.bottom + gap, size.1)
    } else if size.1 <= above {
        (avoid.top - gap - size.1, size.1)
    } else {
        // どちらにも収まらない：広い方に縮めて出す。最小の高さでも足りなければ入力欄に重ねる
        let height = below.max(above).max(min_height).min(work.height()).max(1);
        let top = if below >= above { avoid.bottom + gap } else { avoid.top - gap - height };
        (clamp(top, work.top, work.bottom - height), height)
    };
    let left = clamp(align_x, work.left, work.right - width);
    Some(Rect::from_pos_size(left, top, width, height))
}

/// `lo..=hi` に収める。`hi < lo`（はみ出すほど大きい）ときは `lo` にする。
fn clamp(v: i32, lo: i32, hi: i32) -> i32 {
    v.min(hi).max(lo)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 1920x1080 のモニターで、下に 40px のタスクバーがある
    const WORK: Rect = Rect { left: 0, top: 0, right: 1920, bottom: 1040 };
    const SIZE: (i32, i32) = (640, 420);
    const MIN: (i32, i32) = (420, 260);
    const GAP: i32 = 8;

    fn place(anchor: CallerAnchor) -> Option<Rect> {
        place_popover(&anchor, WORK, SIZE, MIN, GAP)
    }

    fn window() -> Option<Rect> {
        Some(Rect::new(0, 0, 1920, 1040))
    }

    #[test]
    fn nothing_known_keeps_position() {
        assert_eq!(place(CallerAnchor::default()), None);
    }

    #[test]
    fn chat_input_at_bottom_goes_above() {
        // ブラウザの AI チャット：画面下の方にある入力欄
        let field = Rect::new(560, 880, 1360, 980);
        let r = place(CallerAnchor { field: Some(field), caret: None, window: window() }).unwrap();
        assert_eq!(r, Rect::from_pos_size(560, 880 - GAP - 420, 640, 420));
        assert!(r.bottom <= field.top, "入力欄を隠さない");
    }

    #[test]
    fn input_near_top_goes_below() {
        let field = Rect::new(100, 120, 900, 150);
        let r = place(CallerAnchor { field: Some(field), caret: None, window: window() }).unwrap();
        assert_eq!(r, Rect::from_pos_size(100, 150 + GAP, 640, 420));
    }

    #[test]
    fn right_edge_is_respected() {
        // 右端のサイドバーにある狭い入力欄（Cursor のエージェント）
        let field = Rect::new(1500, 900, 1900, 1000);
        let r = place(CallerAnchor { field: Some(field), caret: None, window: window() }).unwrap();
        assert_eq!(r.right, WORK.right);
        assert_eq!(r.left, 1920 - 640);
        assert!(r.bottom <= field.top);
    }

    #[test]
    fn left_edge_on_secondary_monitor_with_negative_coords() {
        // 左側のモニター（x が負）
        let work = Rect::new(-1920, 0, 0, 1040);
        let field = Rect::new(-1950, 500, -1500, 540);
        let anchor = CallerAnchor { field: Some(field), caret: None, window: Some(Rect::new(-1920, 0, 0, 1040)) };
        let r = place_popover(&anchor, work, SIZE, MIN, GAP).unwrap();
        assert_eq!(r.left, -1920);
        assert_eq!(r.top, 540 + GAP);
    }

    #[test]
    fn terminal_uses_caret_line() {
        // ターミナル：フォーカス要素はペイン全体なので、キャレットの行を避ける
        let field = Rect::new(0, 40, 1920, 1040);
        let caret = Rect::new(300, 300, 302, 320);
        let r = place(CallerAnchor { field: Some(field), caret: Some(caret), window: window() }).unwrap();
        assert_eq!(r, Rect::from_pos_size(300, 320 + GAP, 640, 420));
    }

    #[test]
    fn terminal_caret_near_bottom_goes_above() {
        let field = Rect::new(0, 40, 1920, 1040);
        let caret = Rect::new(20, 1000, 22, 1020);
        let r = place(CallerAnchor { field: Some(field), caret: Some(caret), window: window() }).unwrap();
        assert_eq!(r, Rect::from_pos_size(20, 1000 - GAP - 420, 640, 420));
        assert!(r.bottom <= caret.top);
    }

    #[test]
    fn shrinks_when_neither_side_fits() {
        // 縦の真ん中あたりの行：上下どちらも 420 に足りない
        let work = Rect::new(0, 0, 1280, 700);
        let caret = Rect::new(100, 330, 102, 350);
        let anchor = CallerAnchor { field: None, caret: Some(caret), window: Some(work) };
        let r = place_popover(&anchor, work, SIZE, MIN, GAP).unwrap();
        // 下は 700-358=342、上は 330-8=322 → 下に 342 まで縮める
        assert_eq!(r, Rect::from_pos_size(100, 358, 640, 342));
    }

    #[test]
    fn overlaps_only_when_even_min_height_does_not_fit() {
        let work = Rect::new(0, 0, 1280, 400);
        let caret = Rect::new(100, 190, 102, 210);
        let anchor = CallerAnchor { field: None, caret: Some(caret), window: Some(work) };
        let r = place_popover(&anchor, work, SIZE, MIN, GAP).unwrap();
        assert_eq!(r.height(), 260);
        assert!(r.top >= work.top && r.bottom <= work.bottom);
    }

    #[test]
    fn only_window_centers_on_it() {
        let win = Rect::new(1000, 100, 1800, 700);
        let r = place(CallerAnchor { field: None, caret: None, window: Some(win) }).unwrap();
        assert_eq!(r, Rect::from_pos_size(1400 - 320, 400 - 210, 640, 420));
    }

    #[test]
    fn large_field_without_caret_centers_on_field() {
        let field = Rect::new(0, 40, 960, 1040);
        let r = place(CallerAnchor { field: Some(field), caret: None, window: window() }).unwrap();
        assert_eq!(r.center(), (480, 540));
    }

    #[test]
    fn small_screen_clamps_size() {
        let work = Rect::new(0, 0, 500, 300);
        let field = Rect::new(10, 10, 400, 40);
        let anchor = CallerAnchor { field: Some(field), caret: None, window: Some(work) };
        let r = place_popover(&anchor, work, SIZE, MIN, GAP).unwrap();
        assert_eq!(r.width(), 500);
        assert!(r.bottom <= work.bottom && r.top >= work.top);
    }

    #[test]
    fn drops_unreliable_values() {
        let win = Rect::new(100, 100, 900, 700);
        let a = CallerAnchor {
            // 別のウィンドウにあるらしい要素
            field: Some(Rect::new(1000, 100, 1200, 140)),
            // 隠しキャレット (0, 0)
            caret: Some(Rect::new(0, 0, 1, 16)),
            window: Some(win),
        }
        .sanitized();
        assert_eq!(a.field, None);
        assert_eq!(a.caret, None);

        // 入力欄の外にあるキャレットは捨てる
        let a = CallerAnchor {
            field: Some(Rect::new(200, 600, 800, 650)),
            caret: Some(Rect::new(150, 200, 152, 220)),
            window: Some(win),
        }
        .sanitized();
        assert!(a.field.is_some());
        assert_eq!(a.caret, None);

        // 幅 0 のキャレットは使う
        let a = CallerAnchor { field: None, caret: Some(Rect::new(300, 300, 300, 320)), window: Some(win) }.sanitized();
        assert!(a.caret.is_some());
    }
}
