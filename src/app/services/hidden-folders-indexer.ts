import { type App, normalizePath, TAbstractFile } from 'obsidian'
import { extensionNotAllowed } from '../../utils/extensions'
import { log } from '../../utils/log'

type ReconcileFn = (fullPath: string, path: string, silent?: boolean) => Promise<void>
type ListRecursiveChildFn = (parent: string, name: string) => Promise<void>

/**
 * Undocumented internals of the FileSystemAdapter that we rely on.
 * These exist on desktop (FileSystemAdapter) builds of Obsidian.
 * We cast to this shape explicitly rather than polluting the global typings.
 */
interface InternalAdapter {
    files: Record<string, { type: 'file' | 'folder'; realpath: string }>
    watchers?: Record<string, unknown>
    listRecursiveChild: ListRecursiveChildFn
    reconcileFile: ReconcileFn
    reconcileFileInternal(fullPath: string, path: string): Promise<void>
    reconcileFolderCreation(fullPath: string, path: string): Promise<void>
    reconcileDeletion(fullPath: string, path: string, force?: boolean): Promise<void>
    watchHiddenRecursive(path: string): Promise<void>
    trigger(event: string, ...args: unknown[]): void
}

interface PatchMemo {
    originalListRecursiveChild: ListRecursiveChildFn
    originalReconcileFile: ReconcileFn
}

const hasFsENOENT = (err: unknown): boolean =>
    typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT'

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * Makes a set of hidden folders at any depth visible to Obsidian's vault
 * cache, metadata cache and Bases by bypassing the built-in hidden-path
 * filter that the data adapter normally applies.
 *
 * Strategy:
 *  1. Monkey-patch `adapter.listRecursiveChild` and `adapter.reconcileFile`
 *     (desktop only). The originals call an internal check that drops hidden
 *     paths. Our patches skip that check for whitelisted paths.
 *  2. Call `reconcileFolderCreation` for each enabled folder so that
 *     Obsidian indexes every descendant.
 *  3. Call `watchHiddenRecursive` so fs.watch events fire on future changes.
 *
 * On mobile (iOS/Android) the internal methods are not available, so
 * indexing is a no-op. Settings still sync via Obsidian Sync / iCloud.
 */
export class HiddenFoldersIndexer {
    private readonly enabledPrefixes = new Set<string>()
    private readonly watchedPrefixes = new Set<string>()
    private readonly inFlight = new Map<string, Promise<void>>()
    private allowedExtensions: Set<string> = new Set()
    private patches: PatchMemo | null = null

    constructor(private readonly app: App) {}

    /**
     * Whether the current platform has the internal adapter methods needed
     * for hidden folder indexing (desktop Obsidian only).
     */
    private get isDesktop(): boolean {
        return (
            typeof (this.app.vault.adapter as unknown as Record<string, unknown>)[
                'reconcileFile'
            ] === 'function'
        )
    }

    /**
     * Replace the extension allowlist. Paths with extensions not in this set
     * are skipped during indexing and when fs events fire.
     */
    setAllowedExtensions(extensions: readonly string[]): void {
        this.allowedExtensions = new Set(
            extensions.map((e) => e.replace(/^\./, '').trim().toLowerCase()).filter(Boolean)
        )
    }

    getAllowedExtensions(): readonly string[] {
        return Array.from(this.allowedExtensions).sort()
    }

    getEnabledPrefixes(): readonly string[] {
        return Array.from(this.enabledPrefixes)
    }

    isBusy(rawPath: string): boolean {
        return this.inFlight.has(this.normalize(rawPath))
    }

    /**
     * List hidden folders (names starting with ".") that sit at the vault root,
     * excluding Obsidian's own config directory.
     */
    async listHiddenRootFolders(): Promise<string[]> {
        const listed = await this.app.vault.adapter.list('/')
        const configDir = normalizePath(this.app.vault.configDir)
        return listed.folders
            .map((p) => p.replace(/^\/+/, ''))
            .filter((name) => name.startsWith('.') && name !== configDir)
            .sort()
    }

    private static readonly SCAN_SKIP_DIRS = new Set(['node_modules', '.git'])

    /**
     * Recursively scan the vault and return ALL hidden folders at any depth.
     * Uses `adapter.list()` which is cross-platform.
     */
    async listAllHiddenFolders(onProgress?: (currentPath: string) => void): Promise<string[]> {
        const configDir = normalizePath(this.app.vault.configDir)
        const hidden: string[] = []
        const skip = HiddenFoldersIndexer.SCAN_SKIP_DIRS

        const scan = async (vaultRelativeDir: string): Promise<void> => {
            onProgress?.(vaultRelativeDir || '/')

            let listed: { files: string[]; folders: string[] }
            try {
                listed = await this.app.vault.adapter.list(vaultRelativeDir || '/')
            } catch (err) {
                log(
                    `listAllHiddenFolders: FAILED to list "${vaultRelativeDir || '/'}"`,
                    'warn',
                    err
                )
                return
            }

            for (const rawFolder of listed.folders) {
                const folder = rawFolder.replace(/^\/+/, '')
                if (folder === '') continue

                const entryName = folder.includes('/') ? folder.split('/').pop()! : folder
                const fullVaultPath =
                    vaultRelativeDir === '' ? entryName : vaultRelativeDir + '/' + entryName

                if (skip.has(entryName)) continue

                if (entryName.startsWith('.')) {
                    if (fullVaultPath !== configDir) {
                        hidden.push(fullVaultPath)
                    }
                } else {
                    await scan(fullVaultPath)
                }
            }
        }

        await scan('')
        log(`listAllHiddenFolders: found ${hidden.length} hidden folders`, 'debug')
        return hidden
    }

    /**
     * List hidden subfolders within a specific directory (on-demand scan).
     * Used by the tree UI to discover children when a node is expanded.
     */
    async listHiddenFoldersIn(parentPath: string): Promise<string[]> {
        const configDir = normalizePath(this.app.vault.configDir)
        const normalized = this.normalize(parentPath)

        try {
            const listed = await this.app.vault.adapter.list(normalized || '/')
            return listed.folders
                .map((rawF) => {
                    const f = rawF.replace(/^\/+/, '')
                    if (f === '') return ''
                    const entryName = f.includes('/') ? f.split('/').pop()! : f
                    if (!entryName.startsWith('.')) return ''
                    const fullPath = normalized === '' ? entryName : normalized + '/' + entryName
                    return fullPath
                })
                .filter((f): f is string => f !== '' && f !== configDir)
                .sort()
        } catch {
            return []
        }
    }

    isEffectivelyEnabled(rawPath: string): boolean {
        return this.isAnyEnabled(this.normalize(rawPath))
    }

    async sync(paths: readonly string[]): Promise<void> {
        const wanted = new Set(paths.map((p) => this.normalize(p)).filter((p) => p.length > 0))

        for (const existing of Array.from(this.enabledPrefixes)) {
            if (!wanted.has(existing)) {
                await this.disablePath(existing)
            }
        }

        for (const target of wanted) {
            if (!this.enabledPrefixes.has(target)) {
                await this.enablePath(target)
            }
        }
    }

    async enablePath(rawPath: string): Promise<void> {
        const path = this.normalize(rawPath)
        if (path.length === 0) return
        if (this.enabledPrefixes.has(path)) return

        const existing = this.inFlight.get(path)
        if (existing) return existing

        const task = this.runEnable(path)
        this.inFlight.set(path, task)
        try {
            await task
        } finally {
            this.inFlight.delete(path)
        }
    }

    private async runEnable(path: string): Promise<void> {
        // Verify the folder exists using adapter.exists() (cross-platform).
        try {
            const exists = await this.app.vault.adapter.exists(path)
            if (!exists) {
                throw new Error('not found')
            }
        } catch (err) {
            if (err instanceof Error && err.message === 'not found') {
                log(`Hidden folder "${path}" does not exist on disk`, 'warn')
                throw new Error(`Hidden folder "${path}" does not exist on disk`)
            }
            throw err
        }

        this.enabledPrefixes.add(path)

        // Desktop: perform actual indexing through internal adapter methods
        if (this.isDesktop) {
            const adapter = this.internalAdapter()
            this.ensurePatched()

            try {
                await adapter.reconcileFolderCreation(path, path)
            } catch (err) {
                log(`Failed to reconcile folder "${path}"`, 'error', err)
                this.enabledPrefixes.delete(path)
                throw err
            }

            try {
                await adapter.watchHiddenRecursive(path)
                this.watchedPrefixes.add(path)
            } catch (err) {
                log(`Failed to start file watcher for "${path}"`, 'warn', err)
            }
        }

        log(
            `Enabled hidden folder indexing for "${path}"${this.isDesktop ? '' : ' (settings only — desktop required for indexing)'}`,
            'debug'
        )
    }

    async disablePath(rawPath: string): Promise<void> {
        const path = this.normalize(rawPath)
        if (!this.enabledPrefixes.has(path)) return

        const existing = this.inFlight.get(path)
        if (existing) return existing

        const task = this.runDisable(path)
        this.inFlight.set(path, task)
        try {
            await task
        } finally {
            this.inFlight.delete(path)
        }
    }

    private async runDisable(path: string): Promise<void> {
        if (this.isDesktop) {
            const adapter = this.internalAdapter()

            // Stop any watchers we registered under this prefix.
            const watchers = adapter.watchers ?? {}
            for (const key of Object.keys(watchers)) {
                if (this.isUnderPrefix(key, path)) {
                    try {
                        const maybeFn = (
                            adapter as unknown as { stopWatchPath?: (p: string) => void }
                        ).stopWatchPath
                        maybeFn?.call(adapter, key)
                    } catch (err) {
                        log(`Failed to stop watcher for "${key}"`, 'warn', err)
                    }
                }
            }
            this.watchedPrefixes.delete(path)

            // Remove entries from the vault cache (bottom-up).
            const toRemove = this.app.vault
                .getAllLoadedFiles()
                .filter((f: TAbstractFile) => this.isUnderPrefix(f.path, path))
                .sort((a, b) => b.path.length - a.path.length)

            const chunkSize = 250
            for (let i = 0; i < toRemove.length; i++) {
                const file = toRemove[i]
                if (!file) continue
                try {
                    adapter.trigger('raw', file.path)
                    await adapter.reconcileDeletion(file.path, file.path, true)
                } catch (err) {
                    log(`Failed to remove "${file.path}" from vault`, 'warn', err)
                }
                if ((i + 1) % chunkSize === 0) {
                    await yieldToEventLoop()
                }
            }
        }

        this.enabledPrefixes.delete(path)

        if (this.enabledPrefixes.size === 0) {
            this.restorePatches()
        }

        log(`Disabled hidden folder indexing for "${path}"`, 'debug')
    }

    async teardown(): Promise<void> {
        for (const path of Array.from(this.enabledPrefixes)) {
            await this.disablePath(path)
        }
        this.restorePatches()
    }

    private ensurePatched(): void {
        if (!this.isDesktop) return
        if (this.patches !== null) return

        const adapter = this.internalAdapter()
        const originalListRecursiveChild = adapter.listRecursiveChild.bind(adapter)
        const originalReconcileFile = adapter.reconcileFile.bind(adapter)
        const isEnabled = (path: string | undefined): boolean =>
            typeof path === 'string' && this.isAnyEnabled(path)

        adapter.listRecursiveChild = async (parent: string, name: string): Promise<void> => {
            const combined = parent === '' ? name : `${parent}/${name}`
            const normalized = this.normalize(combined)
            if (!isEnabled(normalized)) {
                return originalListRecursiveChild(parent, name)
            }
            if (await this.shouldSkipByExtension(normalized)) {
                return
            }
            adapter.trigger('raw', normalized)
            try {
                await adapter.reconcileFileInternal(normalized, normalized)
            } catch (err) {
                if (hasFsENOENT(err)) {
                    await adapter.reconcileDeletion(normalized, normalized, true)
                } else {
                    log(`listRecursiveChild failed for "${normalized}"`, 'warn', err)
                }
            }
        }

        adapter.reconcileFile = async (e: string, t: string, silent?: boolean): Promise<void> => {
            if (!isEnabled(t)) {
                return originalReconcileFile(e, t, silent)
            }
            if (await this.shouldSkipByExtension(t)) {
                return
            }
            const flag = silent ?? true
            adapter.trigger('raw', t)
            try {
                await adapter.reconcileFileInternal(e, t)
            } catch (err) {
                if (hasFsENOENT(err)) {
                    await adapter.reconcileDeletion(e, t, flag)
                } else {
                    log(`reconcileFile failed for "${t}"`, 'warn', err)
                }
            }
        }

        this.patches = { originalListRecursiveChild, originalReconcileFile }
    }

    private restorePatches(): void {
        if (this.patches === null) return
        const adapter = this.internalAdapter()
        adapter.listRecursiveChild = this.patches.originalListRecursiveChild
        adapter.reconcileFile = this.patches.originalReconcileFile
        this.patches = null
    }

    /**
     * Returns true when `path` points to a file whose extension is not on
     * the allowlist. Uses `adapter.stat()` which is cross-platform.
     */
    private async shouldSkipByExtension(path: string): Promise<boolean> {
        if (!extensionNotAllowed(path, this.allowedExtensions)) return false
        try {
            const s = await this.app.vault.adapter.stat(path)
            return s?.type === 'file'
        } catch {
            return false
        }
    }

    private isAnyEnabled(path: string): boolean {
        for (const prefix of this.enabledPrefixes) {
            if (this.isUnderPrefix(path, prefix)) return true
        }
        return false
    }

    private isUnderPrefix(path: string, prefix: string): boolean {
        if (path === prefix) return true
        return path.startsWith(`${prefix}/`)
    }

    private normalize(path: string): string {
        return normalizePath(path).replace(/^\/+|\/+$/g, '')
    }

    private internalAdapter(): InternalAdapter {
        return this.app.vault.adapter as unknown as InternalAdapter
    }
}
