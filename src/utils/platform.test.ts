import { describe, it, expect, afterEach } from 'vitest'
import { applyPlatformClasses } from './platform'

type ElectronAPI = NonNullable<Window['electronAPI']>

function withElectron(platform: string | null): Window {
  const electronAPI = platform === null ? undefined : ({ isElectron: true, platform } as unknown as ElectronAPI)
  return { electronAPI, document } as unknown as Window
}

describe('applyPlatformClasses', () => {
  afterEach(() => document.documentElement.classList.remove('mac-titlebar'))

  it('marks the macOS desktop app, whose window buttons sit over the page', () => {
    applyPlatformClasses(withElectron('darwin'))
    expect(document.documentElement.classList.contains('mac-titlebar')).toBe(true)
  })

  it('leaves Windows, Linux and the browser alone', () => {
    applyPlatformClasses(withElectron('win32'))
    applyPlatformClasses(withElectron('linux'))
    applyPlatformClasses(withElectron(null))
    expect(document.documentElement.classList.contains('mac-titlebar')).toBe(false)
  })
})
