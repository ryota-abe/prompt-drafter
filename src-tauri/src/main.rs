// リリースビルドで Windows のコンソールを出さない
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    prompt_drafter_lib::run()
}
