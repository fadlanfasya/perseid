#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod assets;
mod theme;
mod views;

use app::{
    CloseOverlay, OpenCommandPalette, PerseidApp, SaveWorkspace, SendActiveRequest, ToggleTheme,
};
use assets::PerseidAssets;
use gpui_kit::*;
use theme::apply_perseid_theme;

fn main() {
    std::panic::set_hook(Box::new(|info| {
        let bt = std::backtrace::Backtrace::force_capture();
        let report = format!("PERSEID PANIC: {info}\n\nBacktrace:\n{bt}\n");
        eprintln!("{report}");
        let log_path = std::env::temp_dir().join("perseid-gpui-crash.log");
        let _ = std::fs::write(&log_path, &report);
    }));

    gpui_kit::application()
        .with_assets(PerseidAssets)
        .run(|cx| {
            gpui_kit::init(cx);
            apply_perseid_theme(true, cx);

            cx.bind_keys([
                KeyBinding::new("ctrl-s", SaveWorkspace, None),
                KeyBinding::new("ctrl-enter", SendActiveRequest, None),
                KeyBinding::new("ctrl-k", OpenCommandPalette, None),
                KeyBinding::new("ctrl-shift-t", ToggleTheme, None),
                KeyBinding::new("escape", CloseOverlay, None),
            ]);

            let window_bounds = WindowBounds::Windowed(Bounds::centered(
                None,
                size(px(1380.0), px(860.0)),
                cx,
            ));

            let options = WindowOptions {
                window_bounds: Some(window_bounds),
                titlebar: Some(TitlebarOptions {
                    title: Some("Perseid".into()),
                    appears_transparent: false,
                    traffic_light_position: None,
                }),
                focus: true,
                show: true,
                ..WindowOptions::default()
            };

            gpui_kit::open_window(options, cx, |window, cx| {
                cx.new(|cx| PerseidApp::new(window, cx))
            })
            .detach_and_log_err(cx);
        });
}
