use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::{App, Hsla, px, rgb};
use perseid_core::domain::HttpMethod;

/// Exact Perseid Slate-Cobalt design tokens converted from `src/renderer/src/tokens.css` (OKLCH -> sRGB).
#[allow(dead_code)]
#[derive(Debug, Clone, Copy)]
pub struct PerseidPalette {
    pub dark: bool,
    pub paper: Hsla,
    pub paper_2: Hsla,
    pub paper_3: Hsla,
    pub input_bg: Hsla,
    pub ink: Hsla,
    pub ink_2: Hsla,
    pub muted: Hsla,
    pub faint: Hsla,
    pub rule: Hsla,
    pub rule_2: Hsla,
    pub accent: Hsla,
    pub accent_hover: Hsla,
    pub accent_ink: Hsla,
    pub accent_soft: Hsla,
    pub ok: Hsla,
    pub ok_soft: Hsla,
    pub warn: Hsla,
    pub warn_soft: Hsla,
    pub info: Hsla,
    pub info_soft: Hsla,
    pub bad: Hsla,
    pub bad_soft: Hsla,
}

impl PerseidPalette {
    pub fn dark() -> Self {
        Self {
            dark: true,
            paper: rgb(0x0a0e12).into(),
            paper_2: rgb(0x11151b).into(),
            paper_3: rgb(0x1b2026).into(),
            input_bg: rgb(0x06080c).into(),
            ink: rgb(0xebeff4).into(),
            ink_2: rgb(0xbec5cd).into(),
            muted: rgb(0x9299a2).into(),
            faint: rgb(0x717881).into(),
            rule: rgb(0x23282f).into(),
            rule_2: rgb(0x3c434c).into(),
            accent: rgb(0x4e87f5).into(),
            accent_hover: rgb(0x5d97ff).into(),
            accent_ink: rgb(0xf8fafd).into(),
            accent_soft: rgb(0x152139).into(),
            ok: rgb(0x41c68f).into(),
            ok_soft: rgb(0x092217).into(),
            warn: rgb(0xebae42).into(),
            warn_soft: rgb(0x2d1f08).into(),
            info: rgb(0x5db2f7).into(),
            info_soft: rgb(0x0c2132).into(),
            bad: rgb(0xf77172).into(),
            bad_soft: rgb(0x331515).into(),
        }
    }

    pub fn light() -> Self {
        Self {
            dark: false,
            paper: rgb(0xf8fafd).into(),
            paper_2: rgb(0xedf0f5).into(),
            paper_3: rgb(0xdfe3ea).into(),
            input_bg: rgb(0xfafcfe).into(),
            ink: rgb(0x10171f).into(),
            ink_2: rgb(0x313942).into(),
            muted: rgb(0x59616c).into(),
            faint: rgb(0x737b85).into(),
            rule: rgb(0xcbd2da).into(),
            rule_2: rgb(0x9199a4).into(),
            accent: rgb(0x3453d3).into(),
            accent_hover: rgb(0x2942c2).into(),
            accent_ink: rgb(0xf8fafd).into(),
            accent_soft: rgb(0xdfe8fe).into(),
            ok: rgb(0x00673b).into(),
            ok_soft: rgb(0xd4f0e1).into(),
            warn: rgb(0x924c00).into(),
            warn_soft: rgb(0xfbe8ce).into(),
            info: rgb(0x0062a6).into(),
            info_soft: rgb(0xd5ebfe).into(),
            bad: rgb(0xb32130).into(),
            bad_soft: rgb(0xffe3e1).into(),
        }
    }

    pub fn for_mode(dark: bool) -> Self {
        if dark { Self::dark() } else { Self::light() }
    }

    pub fn method_color(&self, method: HttpMethod) -> Hsla {
        match method {
            HttpMethod::Get => self.ok,
            HttpMethod::Post => self.accent,
            HttpMethod::Put => self.warn,
            HttpMethod::Patch => self.info,
            HttpMethod::Delete => self.bad,
            HttpMethod::Head | HttpMethod::Options => self.muted,
        }
    }

    pub fn method_soft_bg(&self, method: HttpMethod) -> Hsla {
        match method {
            HttpMethod::Get => self.ok_soft,
            HttpMethod::Post => self.accent_soft,
            HttpMethod::Put => self.warn_soft,
            HttpMethod::Patch => self.info_soft,
            HttpMethod::Delete => self.bad_soft,
            HttpMethod::Head | HttpMethod::Options => self.paper_3,
        }
    }
}

/// Applies Perseid's Slate-Cobalt palette to `gpui-component`'s global `Theme` so built-in
/// controls (`Input`, `Editor`, `Button`, `Checkbox`, `ResizablePanel`, scrollbars) match 1:1.
pub fn apply_perseid_theme(dark: bool, cx: &mut App) {
    let mode = if dark {
        ThemeMode::Dark
    } else {
        ThemeMode::Light
    };
    Theme::change(mode, None, cx);

    let p = PerseidPalette::for_mode(dark);
    Theme::update(cx, |theme| {
        theme.font_size = px(13.0);
        theme.mono_font_size = px(12.5);
        theme.radius = px(4.0);
        theme.radius_lg = px(6.0);
        theme.shadow = false;

        let c = &mut theme.colors;
        c.background = p.paper;
        c.foreground = p.ink;
        c.border = p.rule;
        c.input = p.rule_2;
        c.caret = p.accent;
        c.ring = p.accent;
        c.selection = p.accent_soft;

        c.accent = p.accent_soft;
        c.accent_foreground = p.ink;

        c.primary = p.accent;
        c.primary_hover = p.accent_hover;
        c.primary_active = p.accent;
        c.primary_foreground = p.accent_ink;
        c.button_primary = p.accent;
        c.button_primary_hover = p.accent_hover;
        c.button_primary_active = p.accent;
        c.button_primary_foreground = p.accent_ink;

        let sec_hover: Hsla = if dark {
            rgb(0x28303b).into()
        } else {
            rgb(0xcfd6e2).into()
        };
        let sec_active: Hsla = if dark {
            rgb(0x313a47).into()
        } else {
            rgb(0xc1cad8).into()
        };

        c.secondary = p.paper_3;
        c.secondary_hover = sec_hover;
        c.secondary_active = sec_active;
        c.secondary_foreground = p.ink;
        c.button = p.paper_3;
        c.button_hover = sec_hover;
        c.button_active = sec_active;
        c.button_foreground = p.ink;
        c.button_secondary = p.paper_3;
        c.button_secondary_hover = sec_hover;
        c.button_secondary_active = sec_active;
        c.button_secondary_foreground = p.ink;

        c.danger = p.bad;
        c.danger_hover = p.bad;
        c.danger_active = p.bad;
        c.danger_foreground = p.accent_ink;

        c.success = p.ok;
        c.success_foreground = p.accent_ink;
        c.warning = p.warn;
        c.warning_foreground = p.accent_ink;
        c.info = p.info;
        c.info_foreground = p.accent_ink;

        c.muted = p.paper_2;
        c.muted_foreground = p.muted;

        c.sidebar = p.paper_2;
        c.sidebar_foreground = p.ink;
        c.sidebar_border = p.rule;
        c.sidebar_accent = p.accent_soft;
        c.sidebar_accent_foreground = p.ink;
        c.sidebar_primary = p.accent;
        c.sidebar_primary_foreground = p.accent_ink;

        c.popover = p.paper_2;
        c.popover_foreground = p.ink;

        c.tab_bar = p.paper_2;
        c.tab = p.paper_2;
        c.tab_foreground = p.muted;
        c.tab_active = p.paper;
        c.tab_active_foreground = p.ink;

        c.list = p.paper;
        c.list_even = p.paper_2;
        c.list_head = p.paper_2;
        c.list_hover = p.paper_3;
        c.list_active = p.accent_soft;
        c.list_active_border = p.accent;

        c.table = p.paper;
        c.table_even = p.paper_2;
        c.table_head = p.paper_2;
        c.table_head_foreground = p.muted;
        c.table_hover = p.paper_3;
        c.table_active = p.accent_soft;
        c.table_active_border = p.accent;
        c.table_row_border = p.rule;

        c.title_bar = p.paper_2;
        c.title_bar_border = p.rule;
        c.status_bar = p.paper_2;
        c.status_bar_border = p.rule;

        c.scrollbar = p.paper;
        c.scrollbar_thumb = p.rule_2;
        c.scrollbar_thumb_hover = p.muted;
    });
}
