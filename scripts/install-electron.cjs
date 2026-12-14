const { join } = require('node:path')

process.env.electron_config_cache ??= join(process.cwd(), '.cache', 'electron')
require('electron/install.js')
