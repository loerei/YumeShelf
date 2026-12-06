import {
    CATEGORY_STATE_VERSION,
    normalizeCategoryId,
    normalizeCategoryName,
    createCategoryId,
    flattenTree,
    normalizeCategoryState,
    removeCategorySubtree,
    pruneAssignments,
    CategoryNode,
    CategoryTree,
    CategoryState
} from './tree-utils';
import {
    sanitizeUserPaths,
    extractSanitizedCauseChain
} from '../../shared/path-sanitizer';
import {
    writeAtomicJsonWithBackup,
    readJsonWithBackupRecovery,
    createSerializedQueue,
    AtomicFsAdapter
} from '../core/shared-io';

export type CategoryStateFs = AtomicFsAdapter;

export interface CategoryStateOptions {
    fs: CategoryStateFs;
    stateFile: string;
    retryCount?: number;
    retryDelayMs?: number;
}

export interface CategoryStateService {
    assignGameCategories(gameId: string, categoryIds: string[]): Promise<{ ok: boolean; categoryIds?: string[]; reason?: string }>;
    assignGameToCategory(gameId: string, categoryId: string): Promise<{ ok: boolean; categoryIds?: string[]; reason?: string }>;
    createCategory(options: { parentId?: string | null; name: string }): Promise<{ ok: boolean; category?: CategoryNode; tree?: CategoryTree; reason?: string }>;
    deleteCategory(categoryId: string): Promise<{ ok: boolean; tree?: CategoryTree; removedIds?: string[]; reason?: string }>;
    getAssignmentsForGameId(gameId: string): Promise<string[]>;
    getCategoryTree(): Promise<CategoryTree>;
    loadCategoryState(): Promise<CategoryState>;
    removeGameFromCategory(gameId: string, categoryId: string): Promise<{ ok: boolean; categoryIds?: string[]; reason?: string }>;
    renameCategory(categoryId: string, name: string): Promise<{ ok: boolean; tree?: CategoryTree; reason?: string }>;
    saveCategoryState(nextState: CategoryState): Promise<CategoryState>;
    isDegraded(): boolean;
}

export function createCategoryState({
    fs,
    stateFile,
    retryCount,
    retryDelayMs
}: CategoryStateOptions): CategoryStateService {
    let cachedState: CategoryState | null = null;
    let hasLoadedPersistentState = false;
    let isDegradedState = false;
    const serializedQueue = createSerializedQueue();

    const isPlainRecord = (raw: unknown): raw is Record<string, unknown> =>
        raw !== null && typeof raw === 'object' && !Array.isArray(raw);

    const isDegraded = (): boolean => isDegradedState;

    async function loadCategoryState(): Promise<CategoryState> {
        if (!stateFile) {
            return cachedState || {
                version: CATEGORY_STATE_VERSION,
                tree: [],
                assignments: {}
            };
        }

        const recovery = await readJsonWithBackupRecovery<Record<string, unknown>>(stateFile, {
            fs,
            retryCount,
            retryDelayMs,
            hasLoadedBefore: hasLoadedPersistentState,
            validate: isPlainRecord
        });

        if (recovery.status === 'cold-start') {
            isDegradedState = false;
            return {
                version: CATEGORY_STATE_VERSION,
                tree: [],
                assignments: {}
            };
        }

        if (recovery.status === 'degraded') {
            isDegradedState = true;
            console.error('[CATEGORY_STATE] Storage load failed, entering degraded state:', {
                stateFile: sanitizeUserPaths(stateFile),
                reason: recovery.reason,
                errorChain: recovery.error !== undefined ? extractSanitizedCauseChain(recovery.error) : [],
                backupErrorChain: recovery.backupError !== undefined ? extractSanitizedCauseChain(recovery.backupError) : undefined
            });
            return cachedState || {
                version: CATEGORY_STATE_VERSION,
                tree: [],
                assignments: {}
            };
        }

        hasLoadedPersistentState = true;
        if (recovery.status === 'restored') {
            console.warn('[CATEGORY_STATE][BACKUP_RESTORED] Recovered category state from rolling .bak snapshot:', {
                stateFile: sanitizeUserPaths(stateFile)
            });
        }

        const normalized = normalizeCategoryState(recovery.data);
        cachedState = normalized;
        isDegradedState = false;
        // Pure read: do not write to disk on load
        return normalized;
    }

    async function persistCategoryStateDirectly(nextState: CategoryState): Promise<CategoryState> {
        if (isDegraded()) {
            console.warn('[CATEGORY_STATE] Persistence aborted: category state is in DEGRADED state.', {
                stateFile: sanitizeUserPaths(stateFile)
            });
            return cachedState || nextState;
        }

        const normalized = normalizeCategoryState(nextState);
        if (stateFile) {
            await writeAtomicJsonWithBackup(stateFile, normalized, {
                fs,
                retryCount,
                retryDelayMs
            });
            cachedState = normalized;
            hasLoadedPersistentState = true;
        }
        return normalized;
    }

    async function getCategoryTree(): Promise<CategoryTree> {
        return (await loadCategoryState()).tree;
    }

    async function getAssignmentsForGameId(gameId: string): Promise<string[]> {
        const state = await loadCategoryState();
        return state.assignments[String(gameId || '').trim()] || [];
    }

    async function createCategory({ parentId = null, name }: { parentId?: string | null; name: string }): Promise<{ ok: boolean; category?: CategoryNode; tree?: CategoryTree; reason?: string }> {
        if (isDegraded()) {
            return { ok: false, reason: 'degraded-state' };
        }
        const normalizedName = normalizeCategoryName(name);
        if (!normalizedName) {
            return { ok: false, reason: 'invalid-name' };
        }
        const state = await loadCategoryState();
        const nextNode: CategoryNode = {
            id: createCategoryId(),
            name: normalizedName,
            children: []
        };
        const parentKey = normalizeCategoryId(parentId);
        if (!parentKey) {
            state.tree = [...state.tree, nextNode];
            await persistCategoryStateDirectly(state);
            return { ok: true, category: nextNode, tree: state.tree };
        }

        let inserted = false;
        function append(nodes: CategoryNode[]): CategoryNode[] {
            return nodes.map((node) => {
                if (node.id === parentKey) {
                    inserted = true;
                    return {
                        ...node,
                        children: [...node.children, nextNode]
                    };
                }
                return {
                    ...node,
                    children: append(node.children || [])
                };
            });
        }

        state.tree = append(state.tree);
        if (!inserted) {
            return { ok: false, reason: 'parent-not-found' };
        }
        await persistCategoryStateDirectly(state);
        return { ok: true, category: nextNode, tree: state.tree };
    }

    async function renameCategory(categoryId: string, name: string): Promise<{ ok: boolean; tree?: CategoryTree; reason?: string }> {
        if (isDegraded()) {
            return { ok: false, reason: 'degraded-state' };
        }
        const normalizedId = normalizeCategoryId(categoryId);
        const normalizedName = normalizeCategoryName(name);
        if (!normalizedId || !normalizedName) {
            return { ok: false, reason: 'invalid-input' };
        }
        const state = await loadCategoryState();
        let renamed = false;

        function rename(nodes: CategoryNode[]): CategoryNode[] {
            return nodes.map((node) => {
                if (node.id === normalizedId) {
                    renamed = true;
                    return { ...node, name: normalizedName };
                }
                return {
                    ...node,
                    children: rename(node.children || [])
                };
            });
        }

        state.tree = rename(state.tree);
        if (!renamed) {
            return { ok: false, reason: 'not-found' };
        }
        await persistCategoryStateDirectly(state);
        return { ok: true, tree: state.tree };
    }

    async function deleteCategory(categoryId: string): Promise<{ ok: boolean; tree?: CategoryTree; removedIds?: string[]; reason?: string }> {
        if (isDegraded()) {
            return { ok: false, reason: 'degraded-state' };
        }
        const normalizedId = normalizeCategoryId(categoryId);
        if (!normalizedId) {
            return { ok: false, reason: 'invalid-id' };
        }
        const state = await loadCategoryState();
        const { removedIds, tree } = removeCategorySubtree(state.tree, normalizedId);
        if (removedIds.size === 0) {
            return { ok: false, reason: 'not-found' };
        }
        state.tree = tree;
        state.assignments = pruneAssignments(state.assignments, removedIds);
        await persistCategoryStateDirectly(state);
        return { ok: true, tree: state.tree, removedIds: [...removedIds] };
    }

    async function assignGameToCategory(gameId: string, categoryId: string): Promise<{ ok: boolean; categoryIds?: string[]; reason?: string }> {
        if (isDegraded()) {
            return { ok: false, reason: 'degraded-state' };
        }
        const normalizedGameId = String(gameId || '').trim();
        const normalizedCategoryId = normalizeCategoryId(categoryId);
        if (!normalizedGameId || !normalizedCategoryId) {
            return { ok: false, reason: 'invalid-input' };
        }
        const state = await loadCategoryState();
        const categoryMap = flattenTree(state.tree);
        if (!categoryMap.has(normalizedCategoryId)) {
            return { ok: false, reason: 'category-not-found' };
        }
        const nextIds = new Set(state.assignments[normalizedGameId] || []);
        nextIds.add(normalizedCategoryId);
        state.assignments[normalizedGameId] = [...nextIds];
        await persistCategoryStateDirectly(state);
        return { ok: true, categoryIds: state.assignments[normalizedGameId] };
    }

    async function assignGameCategories(gameId: string, categoryIds: string[]): Promise<{ ok: boolean; categoryIds?: string[]; reason?: string }> {
        if (isDegraded()) {
            return { ok: false, reason: 'degraded-state' };
        }
        const normalizedGameId = String(gameId || '').trim();
        if (!normalizedGameId) {
            return { ok: false, reason: 'invalid-game-id' };
        }
        const state = await loadCategoryState();
        const categoryMap = flattenTree(state.tree);
        const nextIds = [...new Set((Array.isArray(categoryIds) ? categoryIds : [])
            .map((entry) => normalizeCategoryId(entry))
            .filter((entry): entry is string => !!(entry && categoryMap.has(entry))))];
        if (nextIds.length > 0) {
            state.assignments[normalizedGameId] = nextIds;
        } else {
            delete state.assignments[normalizedGameId];
        }
        await persistCategoryStateDirectly(state);
        return { ok: true, categoryIds: state.assignments[normalizedGameId] || [] };
    }

    async function removeGameFromCategory(gameId: string, categoryId: string): Promise<{ ok: boolean; categoryIds?: string[]; reason?: string }> {
        if (isDegraded()) {
            return { ok: false, reason: 'degraded-state' };
        }
        const normalizedGameId = String(gameId || '').trim();
        const normalizedCategoryId = normalizeCategoryId(categoryId);
        if (!normalizedGameId || !normalizedCategoryId) {
            return { ok: false, reason: 'invalid-input' };
        }
        const state = await loadCategoryState();
        const existing = state.assignments[normalizedGameId] || [];
        const nextIds = existing.filter((id) => id !== normalizedCategoryId);
        if (nextIds.length > 0) {
            state.assignments[normalizedGameId] = nextIds;
        } else {
            delete state.assignments[normalizedGameId];
        }
        await persistCategoryStateDirectly(state);
        return { ok: true, categoryIds: state.assignments[normalizedGameId] || [] };
    }

    return {
        assignGameCategories: (gameId: string, categoryIds: string[]) =>
            serializedQueue(() => assignGameCategories(gameId, categoryIds)),
        assignGameToCategory: (gameId: string, categoryId: string) =>
            serializedQueue(() => assignGameToCategory(gameId, categoryId)),
        createCategory: (opts: { parentId?: string | null; name: string }) =>
            serializedQueue(() => createCategory(opts)),
        deleteCategory: (categoryId: string) =>
            serializedQueue(() => deleteCategory(categoryId)),
        getAssignmentsForGameId,
        getCategoryTree,
        loadCategoryState,
        removeGameFromCategory: (gameId: string, categoryId: string) =>
            serializedQueue(() => removeGameFromCategory(gameId, categoryId)),
        renameCategory: (categoryId: string, name: string) =>
            serializedQueue(() => renameCategory(categoryId, name)),
        saveCategoryState: (nextState: CategoryState) =>
            serializedQueue(() => persistCategoryStateDirectly(nextState)),
        isDegraded
    };
}
