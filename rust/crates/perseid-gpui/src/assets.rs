use gpui_kit::{AssetSource, Result, SharedString};
use std::borrow::Cow;

pub const PERSEID_ICON_PATH: &str = "brand/perseid-symbol.svg";
const PERSEID_ICON_BYTES: &[u8] =
    include_bytes!("../../../../src/renderer/src/assets/perseid-symbol-app-icon.svg");

/// Composite asset source combining Perseid's brand SVG with `gpui-kit`'s Lucide icon bundle.
pub struct PerseidAssets;

impl AssetSource for PerseidAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if path == PERSEID_ICON_PATH {
            return Ok(Some(Cow::Borrowed(PERSEID_ICON_BYTES)));
        }
        gpui_kit::assets::Assets.load(path)
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut items = gpui_kit::assets::Assets.list(path)?;
        if PERSEID_ICON_PATH.starts_with(path) {
            items.push(PERSEID_ICON_PATH.into());
        }
        Ok(items)
    }
}
