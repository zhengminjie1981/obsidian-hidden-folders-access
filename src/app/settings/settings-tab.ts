import { App, ButtonComponent, Notice, PluginSettingTab, Setting } from 'obsidian'
import type { HiddenFoldersAccessPlugin } from '../plugin'
import { DEFAULT_ALLOWED_EXTENSIONS } from '../types/plugin-settings.intf'
import { parseExtensions } from '../../utils/extensions'
import { log } from '../../utils/log'

/** Tree node representing either a hidden folder (toggleable) or a non-hidden directory (container). */
interface TreeNode {
    name: string
    path: string
    isHidden: boolean
    children: TreeNode[]
    childrenScanned: boolean // true when hidden subfolders have been scanned on-demand
}

export class HiddenFoldersAccessSettingsTab extends PluginSettingTab {
    plugin: HiddenFoldersAccessPlugin

    constructor(app: App, plugin: HiddenFoldersAccessPlugin) {
        super(app, plugin)
        this.plugin = plugin
    }

    override display(): void {
        const { containerEl } = this
        containerEl.empty()

        this.renderIntro(containerEl)
        void this.renderFolderTree(containerEl)
        this.renderFileTypes(containerEl)
        this.renderSupportHeader(containerEl)
    }

    private renderIntro(containerEl: HTMLElement): void {
        new Setting(containerEl).setName('Hidden folders').setHeading()

        const desc = containerEl.createDiv()
        desc.createEl('p', {
            text: 'Select which hidden folders (names starting with a dot) Obsidian should index. Toggling a folder on kicks off indexing in the background — you can close this tab and keep working while it runs. A notification updates live and disappears when the folder is fully indexed.'
        })
        desc.createEl('p', {
            text: 'Folders are displayed as a tree. Enabling a parent automatically shows all its contents. Expand a disabled folder to selectively enable individual children. The Obsidian configuration folder is always excluded.'
        })

        new Setting(containerEl)
            .setName('Refresh folder list')
            .setDesc(
                'Re-scan the vault to pick up newly created hidden folders. This does not re-index folders that are already enabled — it only refreshes the list below.'
            )
            .addButton((button) =>
                button
                    .setButtonText('Refresh')
                    .setCta()
                    .onClick(() => {
                        this.display()
                        new Notice('Hidden folder list refreshed')
                    })
            )
    }

    // ---- Tree-based folder list ----

    /**
     * Build a tree from a flat list of hidden folder paths.
     * Non-hidden directory segments become intermediate container nodes.
     *
     * E.g. [".claude", "notes/.secret", "project/docs/.config"] becomes:
     *   .claude          (hidden, toggleable)
     *   notes/           (container, expand only)
     *     .secret        (hidden, toggleable)
     *   project/         (container, expand only)
     *     docs/          (container, expand only)
     *       .config      (hidden, toggleable)
     */
    private buildTree(hiddenPaths: string[]): TreeNode[] {
        const root: TreeNode[] = []

        for (const hiddenPath of hiddenPaths) {
            const segments = hiddenPath.split('/')
            let currentLevel = root

            for (let i = 0; i < segments.length; i++) {
                const seg = segments[i] ?? ''
                const segPath = segments.slice(0, i + 1).join('/')
                const isLast = i === segments.length - 1

                let node = currentLevel.find((n) => n.name === seg)
                if (!node) {
                    node = {
                        name: seg,
                        path: segPath,
                        isHidden: isLast, // only the final segment is the hidden folder
                        children: [],
                        childrenScanned: false
                    }
                    currentLevel.push(node)
                } else if (isLast) {
                    node.isHidden = true
                }

                currentLevel = node.children
            }
        }

        const sortNodes = (nodes: TreeNode[]): TreeNode[] => {
            nodes.sort((a, b) => {
                // Hidden (toggleable) first, then containers
                if (a.isHidden !== b.isHidden) return a.isHidden ? -1 : 1
                return a.name.localeCompare(b.name)
            })
            for (const node of nodes) {
                sortNodes(node.children)
            }
            return nodes
        }

        return sortNodes(root)
    }

    private async renderFolderTree(containerEl: HTMLElement): Promise<void> {
        const treeContainer = containerEl.createDiv({ cls: 'hfa-tree' })
        const loading = treeContainer.createEl('p', { text: 'Scanning /' })

        log('renderFolderTree: starting scan', 'debug')
        let hiddenFolders: string[]
        try {
            hiddenFolders = await this.plugin.indexer.listAllHiddenFolders((currentPath) => {
                const display = this.shortenPath(currentPath, 40)
                loading.setText(`Scanning ${display}… (${hiddenFolders?.length ?? 0} found)`)
            })
        } catch (err) {
            log('Failed to list hidden folders', 'error', err)
            loading.setText('Failed to list hidden folders. Check the developer console.')
            return
        }

        log(`renderFolderTree: scan complete, found ${hiddenFolders.length} folders`, 'debug')
        loading.remove()

        if (hiddenFolders.length === 0) {
            treeContainer.createEl('p', {
                text: 'No hidden folders found in the vault.'
            })
            return
        }

        // Clean up stale enabled entries
        const enabled = new Set(this.plugin.settings.enabledFolders)
        const available = new Set(hiddenFolders)
        const stale = [...enabled].filter((p) => !available.has(p))
        if (stale.length > 0) {
            void this.plugin.updateEnabledFolders([...enabled].filter((p) => available.has(p)))
        }

        // Build tree and render root level only
        const tree = this.buildTree(hiddenFolders)
        for (const node of tree) {
            this.renderTreeNode(treeContainer, node, 0)
        }
    }

    private renderTreeNode(container: HTMLElement, node: TreeNode, depth: number): void {
        const itemDiv = container.createDiv({ cls: 'hfa-tree-node' })
        const row = itemDiv.createDiv({ cls: 'hfa-tree-row' })
        row.style.paddingLeft = `${depth * 20}px`

        // Expand arrow (always present — hidden folders may have hidden subfolders)
        const expandBtn = row.createDiv({ cls: 'hfa-expand-btn' })
        expandBtn.textContent = '▶'

        if (node.isHidden) {
            this.renderHiddenNode(itemDiv, row, expandBtn, node, depth)
        } else {
            this.renderContainerNode(itemDiv, row, expandBtn, node, depth)
        }
    }

    /** Render a hidden folder node: toggleable + expandable. */
    private renderHiddenNode(
        itemDiv: HTMLElement,
        row: HTMLElement,
        expandBtn: HTMLElement,
        node: TreeNode,
        depth: number
    ): void {
        const isDirectlyEnabled = this.plugin.settings.enabledFolders.includes(node.path)
        const isAncestorEnabled = this.isAncestorEnabled(node.path)
        const isAutoEnabled = isAncestorEnabled && !isDirectlyEnabled

        // Checkbox
        const checkbox = row.createEl('input', { type: 'checkbox' })
        checkbox.checked = isDirectlyEnabled || isAutoEnabled
        checkbox.disabled = isAncestorEnabled

        if (!isAncestorEnabled) {
            checkbox.onchange = () => {
                const current = new Set(this.plugin.settings.enabledFolders)
                if (checkbox.checked) {
                    current.add(node.path)
                } else {
                    current.delete(node.path)
                    for (const p of [...current]) {
                        if (p.startsWith(node.path + '/')) {
                            current.delete(p)
                        }
                    }
                }
                void this.plugin.updateEnabledFolders([...current])
            }
        }

        // Name
        const nameSpan = row.createSpan({ cls: 'hfa-folder-name' })
        nameSpan.textContent = node.name

        if (isAutoEnabled) {
            const badge = row.createSpan({ cls: 'hfa-auto-badge' })
            badge.textContent = 'auto'
        }

        // Children container
        const childrenDiv = itemDiv.createDiv({ cls: 'hfa-tree-children' })
        childrenDiv.style.display = 'none'

        expandBtn.onclick = async () => {
            if (childrenDiv.style.display === 'none') {
                expandBtn.textContent = '▼'
                childrenDiv.style.display = 'block'

                // Render pre-built children (from tree data) first
                for (const child of node.children) {
                    this.renderTreeNode(childrenDiv, child, depth + 1)
                }

                // On-demand scan for hidden subfolders inside this hidden folder
                if (!node.childrenScanned) {
                    const discovered = await this.plugin.indexer.listHiddenFoldersIn(node.path)
                    for (const childPath of discovered) {
                        // Avoid duplicates
                        const baseName = childPath.split('/').pop()!
                        const childNode: TreeNode = {
                            name: baseName,
                            path: childPath,
                            isHidden: true,
                            children: [],
                            childrenScanned: false
                        }
                        this.renderTreeNode(childrenDiv, childNode, depth + 1)
                    }
                    node.childrenScanned = true
                }

                // Show "empty" message if no children at all
                if (childrenDiv.children.length === 0) {
                    const empty = childrenDiv.createDiv({ cls: 'hfa-no-children' })
                    empty.textContent = '(no hidden subfolders)'
                }
            } else {
                expandBtn.textContent = '▶'
                childrenDiv.style.display = 'none'
            }
        }
    }

    /** Render a non-hidden directory container node: expand-only, no toggle. */
    private renderContainerNode(
        itemDiv: HTMLElement,
        row: HTMLElement,
        expandBtn: HTMLElement,
        node: TreeNode,
        depth: number
    ): void {
        // Name with trailing /
        const nameSpan = row.createSpan({ cls: 'hfa-dir-name' })
        nameSpan.textContent = node.name + '/'

        // Children container
        const childrenDiv = itemDiv.createDiv({ cls: 'hfa-tree-children' })
        childrenDiv.style.display = 'none'

        expandBtn.onclick = () => {
            if (childrenDiv.style.display === 'none') {
                expandBtn.textContent = '▼'
                childrenDiv.style.display = 'block'

                // Render children if not already rendered
                if (childrenDiv.children.length === 0) {
                    for (const child of node.children) {
                        this.renderTreeNode(childrenDiv, child, depth + 1)
                    }
                }
            } else {
                expandBtn.textContent = '▶'
                childrenDiv.style.display = 'none'
            }
        }
    }

    /** Shorten a path by keeping the start and end, replacing the middle with "…". */
    private shortenPath(path: string, maxLen: number): string {
        if (path.length <= maxLen) return path
        const half = Math.floor((maxLen - 1) / 2)
        return path.substring(0, half) + '…' + path.substring(path.length - half)
    }

    /** Check if any ancestor of the given path is enabled (cascading check). */
    private isAncestorEnabled(folderPath: string): boolean {
        for (const enabledPath of this.plugin.settings.enabledFolders) {
            if (folderPath.startsWith(enabledPath + '/')) {
                return true
            }
        }
        return false
    }

    // ---- File types section ----

    private renderFileTypes(containerEl: HTMLElement): void {
        new Setting(containerEl).setName('File types').setHeading()

        const desc = containerEl.createDiv()
        desc.createEl('p', {
            text: 'Comma-separated list of file extensions (without leading dot) that should be indexed inside enabled hidden folders. Folders are always traversed — this list only filters which files are injected into Obsidian. Defaults cover every format Obsidian supports natively (Markdown, Canvas, Bases, images, PDF, audio, video).'
        })
        desc.createEl('p', {
            text: 'Changes are applied when you click Save — this triggers a full rebuild of every enabled folder in the background.'
        })

        let pending = this.plugin.settings.allowedExtensions.join(', ')
        let saveButton: ButtonComponent | null = null

        const isDirty = (raw: string): boolean => {
            const parsed = parseExtensions(raw).join(',')
            const current = this.plugin.settings.allowedExtensions.join(',')
            return parsed !== current
        }

        const refreshDirty = (): void => {
            saveButton?.setDisabled(!isDirty(pending))
        }

        new Setting(containerEl)
            .setName('Allowed extensions')
            .setDesc('e.g. md, canvas, base, png, pdf')
            .addTextArea((textArea) => {
                textArea
                    .setPlaceholder('md, canvas, base, …')
                    .setValue(pending)
                    .onChange((value) => {
                        pending = value
                        refreshDirty()
                    })
                textArea.inputEl.rows = 3
                textArea.inputEl.classList.add('w-full')
            })

        new Setting(containerEl)
            .addButton((button) => {
                saveButton = button
                button
                    .setButtonText('Save')
                    .setCta()
                    .setDisabled(true)
                    .onClick(() => {
                        if (!isDirty(pending)) return
                        const extensions = parseExtensions(pending)
                        void this.plugin.updateAllowedExtensions(extensions)
                        new Notice('Rebuilding enabled folders with the new file-type filter…')
                        saveButton?.setDisabled(true)
                    })
            })
            .addButton((button) =>
                button.setButtonText('Reset to defaults').onClick(() => {
                    pending = [...DEFAULT_ALLOWED_EXTENSIONS].join(', ')
                    void this.plugin.updateAllowedExtensions([...DEFAULT_ALLOWED_EXTENSIONS])
                    new Notice('Allowed extensions reset to defaults. Rebuilding…')
                    this.display()
                })
            )
    }

    private renderSupportHeader(containerEl: HTMLElement): void {
        new Setting(containerEl).setName('Support').setHeading()

        const supportDesc = new DocumentFragment()
        supportDesc.createDiv({
            text: 'Buy me a coffee to support the development of this plugin ❤️'
        })

        new Setting(containerEl).setDesc(supportDesc)

        this.renderBuyMeACoffeeBadge(containerEl)
        const spacing = containerEl.createDiv()
        spacing.classList.add('support-header-margin')
    }

    private renderBuyMeACoffeeBadge(contentEl: HTMLElement | DocumentFragment, width = 175): void {
        const linkEl = contentEl.createEl('a', {
            href: 'https://www.buymeacoffee.com/dsebastien'
        })
        const imgEl = linkEl.createEl('img')
        imgEl.src =
            'https://github.com/dsebastien/obsidian-plugin-template/blob/main/src/assets/buy-me-a-coffee.png?raw=true'
        imgEl.alt = 'Buy me a coffee'
        imgEl.width = width
    }
}
