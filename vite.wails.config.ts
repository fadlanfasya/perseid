import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'desktop/frontend/dist'),
    emptyOutDir: true
  },
  plugins: [
    {
      name: 'wails-csp',
      transformIndexHtml(html) {
        return html.replace(
          /content="default-src 'self';[^"]*"/,
          'content="default-src \'self\' wails:; script-src \'self\' \'unsafe-inline\' wails:; style-src \'self\' \'unsafe-inline\' wails:; img-src \'self\' data: wails:; connect-src \'self\' ws: wss: wails:; object-src \'none\'; base-uri \'self\'; form-action \'self\'"'
        )
      }
    }
  ]
})
