import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The share bridge lives in native files that no native build runs here: read them as text.
const FRONTEND = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(FRONTEND, path), 'utf8')

describe('Android shareFile', () => {
  const plugin = read('android/app/src/main/java/app/rumbo/trips/RumboShellPlugin.java')

  it('writes only to the private cache folder and shares through the FileProvider', () => {
    expect(plugin).toContain('public void shareFile(PluginCall call)')
    expect(plugin).toContain('new File(getContext().getCacheDir(), "shared")')
    expect(plugin).toContain('FileProvider.getUriForFile')
    expect(plugin).toContain('Intent.ACTION_SEND')
    expect(plugin).toContain('FLAG_GRANT_READ_URI_PERMISSION')
  })

  it('takes no path from the caller and reads no other file', () => {
    expect(plugin).not.toMatch(/call\.getString\("(path|uri|url)"\)[\s\S]{0,200}new File/)
    expect(plugin).not.toContain('ContentResolver')
    expect(plugin).not.toContain('getExternalStorage')
  })

  it('deletes old shared copies at start and lets the app clear them', () => {
    expect(plugin).toContain('public void load()')
    expect(plugin).toContain('deleteSharedFiles(true)')
    expect(plugin).toContain('public void clearSharedFiles(PluginCall call)')
  })

  it('rejects the call when no app can take the file', () => {
    expect(plugin).toMatch(/startActivity\(chooser\);[\s\S]*?catch \(RuntimeException e\)[\s\S]*?call\.reject/)
  })

  it('lets the FileProvider serve the shared folder', () => {
    expect(read('android/app/src/main/res/xml/file_paths.xml')).toMatch(/<cache-path name="shared_files" path="shared\/"/)
  })
})

describe('iOS shareFile', () => {
  const swift = read('ios/App/App/CapacitorView.swift')

  it('is a registered plugin method that shares one temporary copy', () => {
    expect(swift).toContain('CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise)')
    expect(swift).toContain('@objc func shareFile(_ call: CAPPluginCall)')
    expect(swift).toContain('override public func load()')
    expect(swift).toContain('CAPPluginMethod(name: "clearSharedFiles", returnType: CAPPluginReturnPromise)')
    expect(swift).toContain('UIActivityViewController(activityItems: [url]')
    expect(swift).toContain('FileManager.default.temporaryDirectory')
  })
})

describe('no general filesystem plugin', () => {
  it('does not depend on @capacitor/filesystem or a share plugin', () => {
    const pkg = read('package.json')
    expect(pkg).not.toContain('@capacitor/filesystem')
    expect(pkg).not.toContain('@capacitor/share')
  })
})
