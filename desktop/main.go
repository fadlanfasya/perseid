package main

import (
	"context"
	"embed"
	"log"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	app := NewApp()

	err := wails.Run(&options.App{
		Title:            "Perseid",
		Width:            1180,
		Height:           700,
		MinWidth:         900,
		MinHeight:        600,
		Frameless:        false,
		DisableResize:    false,
		WindowStartState: options.Normal,
		BackgroundColour: &options.RGBA{R: 15, G: 18, B: 24, A: 255},
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		OnStartup: app.startup,
		OnDomReady: func(ctx context.Context) {
			// Ensure the window and its native title bar always sit cleanly inside the active monitor.
			screens, err := runtime.ScreenGetAll(ctx)
			if err == nil && len(screens) > 0 {
				primary := screens[0]
				for _, s := range screens {
					if s.IsCurrent || s.IsPrimary {
						primary = s
						break
					}
				}
				w, h := runtime.WindowGetSize(ctx)
				maxW := primary.Size.Width - 64
				maxH := primary.Size.Height - 96
				if maxW > 900 && w > maxW {
					w = maxW
				}
				if maxH > 600 && h > maxH {
					h = maxH
				}
				runtime.WindowSetSize(ctx, w, h)
				runtime.WindowCenter(ctx)
			}
		},
		OnShutdown: app.shutdown,
		Bind: []any{
			app,
		},
		Windows: &windows.Options{
			WebviewIsTransparent: false,
			WindowIsTranslucent:  false,
			Theme:                windows.Dark,
		},
	})
	if err != nil {
		log.Fatal(err)
	}
}
