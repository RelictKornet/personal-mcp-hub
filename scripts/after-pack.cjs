// Runs before electron-builder signs the app. Folders synced by iCloud Drive (e.g. ~/Documents) tag files
// with Finder and file-provider attributes, and codesign refuses them ("resource fork, Finder information,
// or similar detritus not allowed"). Removing them lets the build work in any folder.
const { execFileSync } = require('node:child_process')

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === 'darwin') execFileSync('xattr', ['-cr', context.appOutDir])
}
