/**
 * Mark the page for the macOS desktop app. Its window hides the title bar
 * (`titleBarStyle: 'hiddenInset'` in electron/main.ts), so the window buttons
 * sit over the top-left corner of the page. index.css uses the class to keep
 * content out from under them.
 */
export function applyPlatformClasses(win: Window = window): void {
  const electron = win.electronAPI
  if (electron?.isElectron && electron.platform === 'darwin') {
    win.document.documentElement.classList.add('mac-titlebar')
  }
}
