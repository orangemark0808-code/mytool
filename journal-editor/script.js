import { SCHEMA_VERSION, LEGACY_KEYS, storageKey, normalizeDraft, remoteVersion, contentKey, editedDraft, reconcileDrafts, applyWriteResult, writeDraftTransaction, assignUncategorizedToDiary, permanentlyDeleteDraft, defaultCategories, standardCategories, templateOptions, normalizeTemplates, resolveTemplates, TEMPLATE_DOC_ID, TEMPLATE_LIMIT, retireTemplateCategory, RETIRED_TEMPLATE_CATEGORY_ID, applyTemplateText, IMAGE_DOC_PREFIX, IMAGE_MAX_SIDE, IMAGE_MAX_DATA_LENGTH, imageMarkdown, imageInsertion, replaceImageLines, FIXED_CATEGORY_NAMES, orderedCategories, isNoteDraft, BOOKS, BOOK_LABELS, BOOK_CATEGORY_NAMES, categoryBook, isBookCategory, draftBook, draftSubcategory, bookSubcategories, normalizeCategories, mergeCategories, planLegacyImport, blockEdit, enterEdit, exportMarkdown, UNTITLED_TITLE, isUntitledTitle, displayTitle } from './editor-core.mjs?v=2026-12-10-2';
import { escapeHtml, markdownToHtml } from './markdown.mjs?v=2026-12-10-2';

const VERSION = '2026-12-10-2';
const VIEW_KEY = 'orangemania-blog-editor-view-v1';
const SORT_KEY = 'orangemania-journal-list-sort-v1';
const TEMPLATE_KEY = 'orangemania-journal-templates-v1';
const COMPACT_EDITOR_QUERY = '(max-width: 700px)';
const config = window.BLOG_EDITOR_FIREBASE_CONFIG || {};
const $ = (id) => document.getElementById(id);
const titleInput = $('titleInput'), bodyInput = $('bodyInput'), categorySelect = $('categorySelect'), noteStatusSelect = $('noteStatusSelect');
const state = {
  drafts: [], categories: [], currentId: null, editorDraftId: null, createdAtEditorId: null, user: null, view: 'list', mode: 'edit',
  searchQuery: '', categoryFilter: 'all', subFilter: 'all', noteStatusFilter: 'all', showTrash: false, history: [], historyIndex: -1, composing: false,
  listSort: readListSort(),
  pointerType: null,
  previewDirty: true, saveTimers: new Map(), writes: new Map(), session: 0,
  remoteReady: false, categoriesReady: false, categoriesDirty: false, categoriesWriting: false,
  draftsCurrent: false, categoriesCurrent: false, serverSnapshotCount: 0, remoteRefreshNeeded: false,
  deferredDrafts: null, composingInput: null, compositionWaiters: new Set(),
  presenceChecks: new Map(), presenceError: false,
  unsubscribe: null, unsubscribeCategories: null, firebase: null, firebaseReady: false,
  storageFailed: false, storageReadFailed: false, syncError: false, categoryError: false,
  draftListenerFailed: false, categoryListenerFailed: false, listenerGeneration: 0,
  legacyImported: false, legacyReviewShown: false, snapshotCount: 0, serverDrafts: [], serverCategories: [], bulkAssigning: false,
  selectedTrash: new Set(), purgeTargets: [], bulkPurging: false, visibleTrashIds: [], purgedIds: new Set(), listTagEditor: null,
  imageUploading: false, customTemplates: readLocalTemplates(), templateEdit: null, templateEditHost: 'panel',
};
// 画像の保存先。確認サーバーでは架空の保存先に差し替える。
let imageStore = {
  ready: () => Boolean(state.firebaseReady && state.firebase?.setDoc),
  put: (id, record) => state.firebase.setDoc(imageRef(id), record),
  get: async (id) => { const snapshot = await state.firebase.getDoc(imageRef(id)); return snapshot.exists() ? snapshot.data() : null; },
};
const imageCache = new Map();
function imageRef(id, uid = state.user.uid) { return state.firebase.doc(state.db, 'users', uid, 'blogEditorMigrations', IMAGE_DOC_PREFIX + id); }

function currentDraft() { return state.drafts.find((draft) => draft.id === state.currentId); }
function isCompactEditor() {
  return window.matchMedia('(max-width: 700px)').matches || (state.pointerType !== 'mouse' && window.matchMedia(COMPACT_EDITOR_QUERY).matches);
}
function readListSort() {
  try { return localStorage.getItem(SORT_KEY) === 'updatedAt' ? 'updatedAt' : 'createdAt'; } catch { return 'createdAt'; }
}
function changeListSort(value) {
  if (!['createdAt', 'updatedAt'].includes(value) || state.showTrash || state.bulkPurging || state.bulkAssigning) return;
  state.listSort = value; state.listTagEditor = null;
  try { localStorage.setItem(SORT_KEY, value); } catch {}
  renderList();
}
function activeCategories() { return orderedCategories(state.categories); }
function noteStatusLabel(draft) { return draft.noteStatus === 'published' ? '投稿済' : '未投稿'; }
function categoryBadgeKind(draft) { return draftBook(draft, state.categories); }
function bookCategory(book) { return activeCategories().find((category) => category.name === BOOK_CATEGORY_NAMES[book]); }
// 「日記」「note / ドラマ感想」のように、入口と小分けをまとめた表示名。
function draftCategoryLabel(draft, short = false) {
  const book = draftBook(draft, state.categories), sub = draftSubcategory(draft, state.categories);
  if (!sub) return BOOK_LABELS[book];
  const name = categoryName(sub, draft.categoryName) + (state.categories.some((item) => item.id === sub && !item.deleted) ? '' : '（確認待ち）');
  return short ? name : `${BOOK_LABELS[book]} / ${name}`;
}
function categoryOptionsMarkup(selectedId, draft) {
  const option = (value, label) => `<option value="${escapeHtml(value)}" ${value === (selectedId || '') ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  let markup = selectedId ? '' : option('', '日記（未分類）');
  const known = new Set();
  for (const book of BOOKS) {
    const base = bookCategory(book), items = [];
    if (base) { known.add(base.id); items.push(option(base.id, BOOK_LABELS[book])); }
    for (const category of bookSubcategories(state.categories, book)) { known.add(category.id); items.push(option(category.id, `${BOOK_LABELS[book]} / ${category.name}`)); }
    if (items.length) markup += `<optgroup label="${BOOK_LABELS[book]}">${items.join('')}</optgroup>`;
  }
  if (selectedId && !known.has(selectedId)) markup += option(selectedId, `${categoryName(selectedId, draft?.category === selectedId ? draft.categoryName : '')}（確認待ち）`);
  return markup;
}
function categoryName(id, fallback = '') {
  if (!id) return '未分類';
  const category = state.categories.find((item) => item.id === id);
  return category ? category.name : fallback || '未取得のカテゴリ';
}
function draftKey(uid, id) { return `${storageKey(uid)}:draft:${encodeURIComponent(id)}`; }
function readArray(key) {
  const raw = localStorage.getItem(key);
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('Invalid local journal data');
  return parsed;
}
function loadAccount(uid) {
  const raw = localStorage.getItem(storageKey(uid));
  if (!raw) return { drafts: [], categories: defaultCategories(), currentId: null };
  const saved = JSON.parse(raw);
  if (!Array.isArray(saved.ids)) throw new Error('Invalid local journal index');
  const purgedIds = Array.isArray(saved.purgedIds) ? saved.purgedIds : [];
  return { ...saved, categories: normalizeCategories(saved.categories), drafts: saved.ids.filter((id) => !purgedIds.includes(id)).map((id) => {
    const value = localStorage.getItem(draftKey(uid, id));
    if (!value) throw new Error('A locally saved journal is missing');
    return normalizeDraft(JSON.parse(value), { id });
  }) };
}
// Write only the changed article on each keystroke, then its small account index.
// The legacy store is never erased by migration. Explicit permanent deletion
// removes only its account-owned article records through the separate helper.
function persistLocal(changedIds = null) {
  if (!state.user || state.storageReadFailed) return false;
  try {
    const drafts = changedIds ? state.drafts.filter((draft) => changedIds.includes(draft.id)) : state.drafts;
    for (const draft of drafts) localStorage.setItem(draftKey(state.user.uid, draft.id), JSON.stringify(draft));
    localStorage.setItem(storageKey(state.user.uid), JSON.stringify({ ids: state.drafts.map((draft) => draft.id), categories: state.categories, currentId: state.currentId, categoriesDirty: state.categoriesDirty, legacyImported: state.legacyImported, purgedIds: [...state.purgedIds] }));
    state.storageFailed = false; return true;
  } catch { state.storageFailed = true; refreshSyncStatus(); return false; }
}
function removeLocalDraftRecords(ids) {
  for (const id of ids) { state.purgedIds.add(id); state.selectedTrash.delete(id); }
  if (ids.includes(state.editorDraftId)) {
    state.editorDraftId = null; titleInput.value = bodyInput.value = ''; resetHistory(); $('preview').innerHTML = ''; updatePreview();
  }
  if (!state.user || !persistLocal([])) return false;
  try {
    for (const id of ids) localStorage.removeItem(draftKey(state.user.uid, id));
    return true;
  } catch { state.storageFailed = true; return false; }
}
function refreshSyncStatus() {
  let text, kind = '';
  const pending = state.drafts.some((draft) => draft.pendingSync) || state.categoriesDirty;
  if (!state.user) text = navigator.onLine ? 'ログインが必要' : 'オフライン';
  else if (state.storageReadFailed || state.storageFailed) { text = '端末に保存できません・バックアップしてください'; kind = 'error'; }
  else if (!navigator.onLine) text = pending ? '端末に保存済み・未同期' : 'オフライン・端末に保存済み';
  else if (state.syncError || state.categoryError || state.presenceError) { text = '端末に保存済み・同期エラー'; kind = 'error'; }
  else if (state.writes.size || state.categoriesWriting) text = '端末に保存済み・同期中';
  else if (pending) text = '端末に保存済み・未同期';
  else if (!state.remoteReady || !state.categoriesReady || !state.draftsCurrent || !state.categoriesCurrent || state.remoteRefreshNeeded || state.presenceChecks.size || !draftsMatchServer()) text = '同期を確認中';
  else { text = 'クラウド同期済み'; kind = 'synced'; }
  for (const id of ['syncStatus', 'editorSyncStatus']) { if ($(id).textContent !== text) $(id).textContent = text; $(id).className = `${id === 'syncStatus' ? 'sync-status' : 'toolbar-save-status'} ${kind}`; }
  updateBulkCategoryControls(); updateTrashControls();
}
function draftsMatchServer() {
  const remote = new Map(state.serverDrafts.map((draft) => [draft.id, remoteVersion(draft)]));
  return remote.size === state.drafts.length && state.drafts.every((draft) => remote.get(draft.id) === remoteVersion(draft));
}
function remoteDraftsRef(uid = state.user.uid) { return state.firebase.collection(state.db, 'users', uid, 'blogEditorDrafts'); }
// Existing account-owned metadata collection: no extra security permissions.
function categoriesRef(uid = state.user.uid) { return state.firebase.doc(state.db, 'users', uid, 'blogEditorMigrations', 'editorCategoriesV2'); }
function queueSave(id, delay = 400) {
  clearTimeout(state.saveTimers.get(id));
  state.saveTimers.set(id, setTimeout(() => { state.saveTimers.delete(id); void saveDraftById(id); }, delay));
}
async function saveDraftById(id) {
  if (!state.user || !state.firebaseReady || !state.remoteReady || !navigator.onLine || state.storageReadFailed || state.writes.has(id) || state.purgedIds.has(id)) return;
  if (state.composing && state.currentId === id) return;
  const draft = state.drafts.find((item) => item.id === id);
  if (!draft?.pendingSync || !persistLocal([id])) return;
  const sent = { ...draft }, uid = state.user.uid, session = state.session, snapshotCount = state.serverSnapshotCount;
  state.writes.set(id, sent.revision); refreshSyncStatus();
  try {
    const result = await writeDraftTransaction(state.firebase, remoteDraftsRef(uid), sent);
    // An earlier upload may finish after IME composition has begun. Keep its
    // result pending until the latest input is safely captured locally.
    while (session === state.session && state.composing && state.currentId === id) {
      await new Promise((resolve) => state.compositionWaiters.add(resolve));
    }
    if (session !== state.session || state.user?.uid !== uid) return;
    const applied = applyWriteResult(state.drafts, sent, result, state.currentId);
    state.drafts = applied.drafts; state.currentId = applied.activeId; state.syncError = false;
    if (state.view === 'editor' && state.currentId) state.editorDraftId = state.currentId;
    if (result.kind === 'removed') {
      removeLocalDraftRecords([sent.id]); toast('別端末で完全削除された記事のごみ箱データを除去しました');
    }
    if (result.kind === 'conflict') {
      if (state.currentId === result.saved.id) titleInput.value = currentDraft().title;
      toast('別端末と競合したため、あなたの文章を別の下書きに保存しました');
    }
    // A listener update skipped while this write was in flight may be newer
    // than the write result. Do not replay it blindly: it could also predate
    // the commit. Request a fresh server snapshot once the writes settle.
    if (state.serverSnapshotCount > snapshotCount) {
      const expected = result.kind === 'saved' ? [[id, result.saved]]
        : result.kind === 'conflict' ? [[id, result.original], [result.saved.id, result.saved]] : [[id, null]];
      if (expected.some(([draftId, saved]) => {
        const remote = state.serverDrafts.find((item) => item.id === draftId);
        return saved ? !remote || remoteVersion(remote) !== remoteVersion(saved) : Boolean(remote);
      })) state.remoteRefreshNeeded = true;
    }
    persistLocal(); updateDraftTimestamps(); renderList();
  } catch (error) {
    if (session === state.session) { state.syncError = true; console.error('Journal sync failed:', error.code || error.name); }
  } finally {
    if (session === state.session) {
      state.writes.delete(id);
      if (!state.writes.size && state.remoteRefreshNeeded && navigator.onLine) restartRemoteSync();
      refreshSyncStatus();
      if (!state.syncError) for (const item of state.drafts.filter((entry) => entry.pendingSync)) queueSave(item.id);
    }
  }
}
async function syncCategories() {
  if (!state.user || !state.firebaseReady || !state.categoriesReady || !state.categoriesDirty || state.categoriesWriting || !navigator.onLine || state.storageReadFailed || !persistLocal([])) return;
  const uid = state.user.uid, session = state.session, sent = JSON.stringify(state.categories), records = normalizeCategories(state.categories);
  state.categoriesWriting = true; refreshSyncStatus();
  try {
    const saved = await state.firebase.runTransaction(state.db, async (transaction) => {
      const ref = categoriesRef(uid), snapshot = await transaction.get(ref);
      const merged = mergeCategories(records, snapshot.exists() ? snapshot.data().records : []);
      transaction.set(ref, { records: merged, schemaVersion: SCHEMA_VERSION, kind: 'editorCategories' }); return merged;
    });
    if (session !== state.session) return;
    const unchanged = JSON.stringify(state.categories) === sent;
    state.categories = mergeCategories(state.categories, saved);
    state.categoriesDirty = !unchanged && JSON.stringify(state.categories) !== JSON.stringify(saved);
    state.categoryError = false; persistLocal([]); renderCategoryOptions(); renderCategoryManageList(); renderList();
  } catch (error) {
    if (session === state.session) { state.categoryError = true; console.error('Category sync failed:', error.code || error.name); }
  } finally {
    if (session === state.session) { state.categoriesWriting = false; refreshSyncStatus(); if (state.categoriesDirty && !state.categoryError) void syncCategories(); }
  }
}
function retrySync() {
  if (!state.user) return refreshSyncStatus();
  state.syncError = state.categoryError = false;
  restartRemoteSync();
  pumpSync();
}
function restartRemoteSync() {
  state.unsubscribe?.(); state.unsubscribeCategories?.(); startRemoteSync();
}
function invalidateSyncConfirmation() {
  state.draftsCurrent = state.categoriesCurrent = false; refreshSyncStatus();
}
function pumpSync() {
  if (!persistLocal()) return;
  for (const draft of state.drafts.filter((item) => item.pendingSync)) queueSave(draft.id, 0);
  void syncCategories(); refreshSyncStatus();
}
function scheduleSave() {
  let draft = currentDraft();
  // currentId may be restored at login while the editor is still empty, or
  // receive newer remote data while the editor is hidden. Only save fields
  // that are visibly loaded for this article.
  if (!draft || draft.deletedAt || !state.user || state.view !== 'editor' || state.editorDraftId !== draft.id) return;
  const category = categorySelect.value || null;
  const categoryLabel = category ? categoryName(category, draft.category === category ? draft.categoryName : '') : '';
  const noteStatus = isNoteDraft({ category, categoryName: categoryLabel }, state.categories) ? (noteStatusSelect.value === 'published' ? 'published' : 'unpublished') : draft.noteStatus;
  const changes = { title: titleInput.value.trim() || (isUntitledTitle(draft.title) ? draft.title : UNTITLED_TITLE), body: bodyInput.value, category, categoryName: categoryLabel, noteStatus };
  if (draft.title === changes.title && draft.body === changes.body && draft.category === changes.category && draft.categoryName === changes.categoryName && draft.noteStatus === changes.noteStatus) return;
  draft = editedDraft(draft, changes);
  state.drafts = state.drafts.map((item) => item.id === draft.id ? draft : item);
  persistLocal([draft.id]); updateDraftTimestamps(); refreshSyncStatus(); queueSave(draft.id);
}
function applyRemoteDrafts(remote, authoritative, onlyId = null, confirmedMissingIds = new Set()) {
  const previous = currentDraft(), visible = state.view === 'editor';
  const protectedIds = new Set(state.writes.keys());
  if (state.composing && state.currentId) {
    protectedIds.add(state.currentId);
    if (authoritative) state.deferredDrafts = { id: state.currentId, drafts: remote.filter((draft) => draft.id === state.currentId) };
  }
  const local = onlyId ? state.drafts.filter((draft) => draft.id === onlyId) : state.drafts;
  const merged = reconcileDrafts(local, remote, { authoritative, writingIds: protectedIds, confirmedMissingIds });
  state.drafts = onlyId ? [...state.drafts.filter((draft) => draft.id !== onlyId), ...merged.drafts] : merged.drafts;
  if (state.currentId && !state.drafts.some((draft) => draft.id === state.currentId)) state.currentId = null;
  persistLocal();
  if (merged.removedIds.length) removeLocalDraftRecords(merged.removedIds);
  const next = currentDraft();
  if (visible && previous && (!next || next.deletedAt) && !state.composing) {
    state.currentId = state.editorDraftId = null;
    titleInput.value = bodyInput.value = ''; resetHistory(); updatePreview(); showView('list');
    toast('別端末で削除された記事を一覧に反映しました');
  }
  if (visible && previous && next && !next.deletedAt && contentKey(previous) !== contentKey(next) && !previous.pendingSync && !state.composing) {
    const start = bodyInput.selectionStart, end = bodyInput.selectionEnd, scroll = bodyInput.scrollTop;
    titleInput.value = isUntitledTitle(next.title) ? '' : next.title; bodyInput.value = next.body;
    bodyInput.setSelectionRange(Math.min(start, next.body.length), Math.min(end, next.body.length)); bodyInput.scrollTop = scroll;
    renderCategoryOptions(); updatePreview(); recordHistory(); toast('別端末での変更を反映しました');
  }
  updateDraftTimestamps(); renderList(); refreshSyncStatus(); updateMigrationPanel();
}
// Repair historical local purge markers and verify missing records through a
// server-only document read. Never let a lagging query decide physical deletion.
function checkDraftPresence() {
  if (!state.user || !state.draftsCurrent || !navigator.onLine) return;
  const remoteIds = new Set(state.serverDrafts.map((draft) => draft.id));
  const ids = new Set(state.serverDrafts.filter((draft) => state.purgedIds.has(draft.id)).map((draft) => draft.id));
  for (const draft of state.drafts) {
    if (!remoteIds.has(draft.id) && draft.baseVersion && !draft.pendingSync) ids.add(draft.id);
  }
  for (const id of ids) {
    if (!state.presenceChecks.has(id) && !state.writes.has(id) && !(state.composing && state.currentId === id)) void verifyDraftPresence(id);
  }
}
async function verifyDraftPresence(id) {
  const session = state.session, generation = state.listenerGeneration, serial = state.serverSnapshotCount;
  const before = state.drafts.find((draft) => draft.id === id), revision = before?.revision;
  const token = {}; state.presenceChecks.set(id, token); refreshSyncStatus();
  let retry = false;
  try {
    const snapshot = await state.firebase.getDocFromServer(state.firebase.doc(remoteDraftsRef(), id));
    if (session !== state.session || generation !== state.listenerGeneration) return;
    const live = state.drafts.find((draft) => draft.id === id);
    if (serial !== state.serverSnapshotCount || live?.revision !== revision || state.writes.has(id) || (state.composing && state.currentId === id)) { retry = true; return; }
    if (snapshot.metadata?.fromCache || snapshot.metadata?.hasPendingWrites) throw new Error('Server confirmation required');
    if (snapshot.exists()) {
      const incoming = normalizeDraft(snapshot.data(), { remote: true, id });
      state.purgedIds.delete(id);
      state.serverDrafts = [...state.serverDrafts.filter((draft) => draft.id !== id), incoming];
      applyRemoteDrafts([incoming], true, id);
    } else {
      state.serverDrafts = state.serverDrafts.filter((draft) => draft.id !== id);
      applyRemoteDrafts([], true, id, new Set([id]));
    }
  } catch (error) {
    if (session === state.session && generation === state.listenerGeneration) {
      state.presenceError = true; console.error('Journal presence check failed:', error.code || error.name);
    }
  } finally {
    if (state.presenceChecks.get(id) === token) {
      state.presenceChecks.delete(id); refreshSyncStatus();
      if (retry) checkDraftPresence();
    }
  }
}
function finishComposition() {
  if (!state.composing) return;
  // Capture the final value before releasing remote results or changing IDs.
  const composedBody = state.composingInput === bodyInput;
  scheduleSave(); state.composing = false; state.composingInput = null;
  if (composedBody) scheduleTypewriter();
  updatePreview(); recordHistory();
  const deferred = state.deferredDrafts; state.deferredDrafts = null;
  if (deferred) applyRemoteDrafts(deferred.drafts, true, deferred.id);
  renderCategoryOptions();
  for (const resolve of state.compositionWaiters) resolve();
  state.compositionWaiters.clear();
  if (currentDraft()?.pendingSync) queueSave(state.currentId);
  checkDraftPresence();
}
function startRemoteSync() {
  const uid = state.user.uid, session = state.session, generation = ++state.listenerGeneration;
  state.remoteReady = state.categoriesReady = false;
  state.draftsCurrent = state.categoriesCurrent = state.remoteRefreshNeeded = false;
  state.deferredDrafts = null;
  state.presenceChecks.clear(); state.presenceError = false;
  state.draftListenerFailed = state.categoryListenerFailed = false;
  const valid = () => session === state.session && generation === state.listenerGeneration;
  const fail = (kind) => (error) => {
    if (!valid()) return;
    if (kind === 'drafts') { state.syncError = state.draftListenerFailed = true; state.remoteReady = state.draftsCurrent = false; }
    else { state.categoryError = state.categoryListenerFailed = true; state.categoriesReady = state.categoriesCurrent = false; }
    refreshSyncStatus(); console.error('Journal listener failed:', error.code || error.name);
  };
  state.unsubscribe = state.firebase.onSnapshot(remoteDraftsRef(uid), { includeMetadataChanges: true }, (snapshot) => {
    if (!valid()) return;
    state.snapshotCount++;
    const authoritative = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
    state.draftsCurrent = authoritative;
    const remote = snapshot.docs.map((item) => normalizeDraft(item.data(), { remote: true, id: item.id }));
    if (authoritative) { state.remoteReady = true; state.syncError = false; state.serverDrafts = remote; state.serverSnapshotCount++; }
    applyRemoteDrafts(remote.filter((draft) => !state.purgedIds.has(draft.id)), authoritative);
    if (authoritative) { checkDraftPresence(); pumpSync(); retireOldTemplateCategory(); void loadRemoteTemplates(); }
  }, fail('drafts'));
  state.unsubscribeCategories = state.firebase.onSnapshot(categoriesRef(uid), { includeMetadataChanges: true }, (snapshot) => {
    if (!valid()) return;
    const authoritative = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
    state.categoriesCurrent = authoritative;
    if (snapshot.exists()) state.categories = mergeCategories(state.categories, snapshot.data().records);
    if (authoritative) {
      state.categoriesReady = true;
      state.categoryError = false;
      const remote = snapshot.exists() ? normalizeCategories(snapshot.data().records) : [];
      state.serverCategories = remote;
      state.categoriesDirty = JSON.stringify(mergeCategories(remote, state.categories)) !== JSON.stringify(remote);
    }
    persistLocal([]); renderCategoryOptions(); renderCategoryManageList(); renderList(); refreshSyncStatus(); updateMigrationPanel();
    if (authoritative) { void syncCategories(); retireOldTemplateCategory(); }
  }, fail('categories'));
}
function stopSession() {
  state.unsubscribe?.(); state.unsubscribeCategories?.(); state.unsubscribe = state.unsubscribeCategories = null;
  for (const timer of state.saveTimers.values()) clearTimeout(timer);
  state.saveTimers.clear(); state.writes.clear(); state.session++; state.categoriesWriting = false;
  state.composing = false; state.composingInput = null; state.deferredDrafts = null;
  state.presenceChecks.clear(); state.presenceError = false;
  state.draftsCurrent = state.categoriesCurrent = state.remoteRefreshNeeded = false;
  for (const resolve of state.compositionWaiters) resolve();
  state.compositionWaiters.clear();
}
async function handleAuth(user) {
  closeCreatedAtEditor();
  if (state.user) persistLocal();
  stopSession(); state.user = user; state.currentId = state.editorDraftId = null; state.drafts = []; state.categories = []; state.purgedIds.clear();
  state.remoteReady = state.categoriesReady = state.syncError = state.categoryError = state.storageFailed = state.storageReadFailed = false;
  state.legacyImported = state.categoriesDirty = state.showTrash = false;
  state.bulkAssigning = false; $('bulkDiaryResult').textContent = ''; $('bulkDiaryConfirmation').classList.add('hidden');
  state.selectedTrash.clear(); state.purgeTargets = []; state.bulkPurging = false; state.visibleTrashIds = [];
  state.listTagEditor = null; imageCache.clear(); state.imageUploading = false;
  $('purgeConfirmation').classList.add('hidden'); $('purgeTitles').innerHTML = ''; $('purgeResult').textContent = '';
  state.legacyReviewShown = false;
  state.serverDrafts = []; state.serverCategories = [];
  state.searchQuery = ''; state.categoryFilter = state.subFilter = state.noteStatusFilter = 'all'; $('searchInput').value = '';
  titleInput.value = bodyInput.value = ''; resetHistory(); updatePreview();
  $('loginButton').hidden = Boolean(user); $('logoutButton').hidden = !user;
  $('authGate').classList.toggle('hidden', Boolean(user)); document.querySelector('.header-actions').classList.toggle('hidden', !user);
  if (!user) {
    for (const view of ['home', 'editor', 'list', 'settings']) $(`${view}View`).classList.add('hidden');
    titleInput.value = bodyInput.value = ''; resetHistory(); updatePreview(); updateToolbarVisibility(); refreshSyncStatus(); return;
  }
  try {
    const account = loadAccount(user.uid); state.drafts = account.drafts; state.categories = account.categories;
    state.purgedIds = new Set(Array.isArray(account.purgedIds) ? account.purgedIds.filter((id) => typeof id === 'string') : []);
    state.currentId = account.currentId || null; state.categoriesDirty = account.categoriesDirty || false; state.legacyImported = account.legacyImported || false;
  } catch { state.storageReadFailed = true; state.categories = defaultCategories(); toast('端末の保存データを読み込めませんでした。元データは保持しています'); }
  updateStorageUi(); showView('home'); updateMigrationPanel(); refreshSyncStatus(); startRemoteSync();
}
async function logout() {
  scheduleSave();
  if (!persistLocal() && !confirm('端末への保存に失敗しています。.md保存でバックアップするまでログアウトを中止することをおすすめします。ログアウトしますか？')) return;
  try { await state.firebase.signOut(state.auth); } catch { toast('ログアウトできませんでした'); }
}
async function setupFirebase() {
  $('loginButton').disabled = $('gateLoginButton').disabled = true;
  if (!(config.apiKey && config.projectId && config.appId)) return;
  try {
    const [app, auth, firestore] = await Promise.all([import('https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js'), import('https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js'), import('https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js')]);
    state.firebase = { ...app, ...auth, ...firestore }; state.app = state.firebase.initializeApp(config);
    state.auth = state.firebase.getAuth(state.app); state.db = state.firebase.getFirestore(state.app); state.firebaseReady = true;
    $('loginButton').disabled = $('gateLoginButton').disabled = false; state.firebase.onAuthStateChanged(state.auth, handleAuth);
  } catch (error) { toast('ログインの準備に失敗しました。通信状態を確認してください'); console.error('Firebase initialization failed:', error.code || error.name); }
}
function signInWithGoogle() {
  if (!state.firebaseReady) return;
  state.firebase.signInWithPopup(state.auth, new state.firebase.GoogleAuthProvider()).catch((error) => { toast('Googleログインを完了できませんでした'); console.error('Google login failed:', error.code || error.name); });
}

function renderCategoryOptions(selectedId = currentDraft()?.category) {
  if (state.composing) return;
  categorySelect.innerHTML = categoryOptionsMarkup(selectedId || null, currentDraft()); categorySelect.value = selectedId || '';
  updateNoteStatusControls();
}
function updateNoteStatusControls() {
  const draft = currentDraft();
  const selected = { category: categorySelect.value || null, categoryName: draft?.category === categorySelect.value ? draft.categoryName : '' };
  const note = isNoteDraft(selected, state.categories);
  $('noteStatusField').hidden = !note;
  // テンプレート（ドラマ感想）は note の記事だけで使う。日記は本文に集中できる画面にする。
  $('templateButton').hidden = !note;
  if (!note && !$('templatePanel').classList.contains('hidden')) closeTemplatePanel();
  noteStatusSelect.value = draft?.noteStatus === 'published' ? 'published' : 'unpublished';
}
function renderCategoryManageList() {
  $('categoryManageList').innerHTML = BOOKS.map((book) => {
    const items = bookSubcategories(state.categories, book), other = book === 'diary' ? 'note' : 'diary';
    const rows = items.length ? items.map((category, index) => `<li class="category-manage-row"><span class="category-manage-name">${escapeHtml(category.name)}</span><div class="category-manage-actions"><button type="button" data-move-up="${escapeHtml(category.id)}" ${index === 0 ? 'disabled' : ''} aria-label="${escapeHtml(category.name)}を上へ">↑</button><button type="button" data-move-down="${escapeHtml(category.id)}" ${index === items.length - 1 ? 'disabled' : ''} aria-label="${escapeHtml(category.name)}を下へ">↓</button><button type="button" class="category-book-move" data-move-book="${escapeHtml(category.id)}" aria-label="${escapeHtml(category.name)}を${BOOK_LABELS[other]}へ移す">${BOOK_LABELS[other]}へ</button><button type="button" class="delete" data-delete-category="${escapeHtml(category.id)}" aria-label="${escapeHtml(category.name)}を削除">×</button></div></li>`).join('') : '<li class="category-manage-empty">まだありません。</li>';
    return `<li class="category-manage-book" data-book-kind="${book}"><h3>${BOOK_LABELS[book]}のカテゴリ</h3><ul>${rows}</ul></li>`;
  }).join('');
}
function changedCategories() { state.categoriesDirty = true; persistLocal([]); renderCategoryOptions(); renderCategoryManageList(); renderList(); refreshSyncStatus(); void syncCategories(); }
function addCategory(name, book = 'diary') {
  const trimmed = name.trim().slice(0, 30); if (!trimmed) return false;
  if (!BOOKS.includes(book)) book = 'diary';
  if (FIXED_CATEGORY_NAMES.includes(trimmed) || activeCategories().some((category) => category.name === trimmed)) { toast('同じ名前のカテゴリがあります'); return false; }
  const order = Math.max(-1, ...state.categories.map((category) => Number.isFinite(category.order) ? category.order : 0)) + 1;
  state.categories.push({ id: crypto.randomUUID(), name: trimmed, order, updatedAt: new Date().toISOString(), deleted: false, book }); changedCategories();
  toast(`${BOOK_LABELS[book]}に「${trimmed}」を追加しました`); return true;
}
function moveCategory(id, direction) {
  const target = state.categories.find((category) => category.id === id && !category.deleted);
  if (!target || isBookCategory(target)) return;
  const siblings = bookSubcategories(state.categories, categoryBook(target)), index = siblings.indexOf(target), other = siblings[index + direction];
  if (index < 0 || !other) return;
  const categories = activeCategories(), a = categories.indexOf(target), b = categories.indexOf(other);
  [categories[a], categories[b]] = [categories[b], categories[a]];
  const now = new Date().toISOString();
  for (const [order, category] of categories.entries()) if (category.order !== order) { category.order = order; category.updatedAt = now; }
  changedCategories();
}
// 小分けカテゴリを日記⇔noteの間で移す。記事はカテゴリについていくので、記事自体は書き換えない。
function moveCategoryBook(id) {
  const category = state.categories.find((item) => item.id === id && !item.deleted);
  if (!category || isBookCategory(category)) return;
  category.book = categoryBook(category) === 'note' ? 'diary' : 'note'; category.updatedAt = new Date().toISOString();
  changedCategories(); toast(`「${category.name}」を${BOOK_LABELS[category.book]}へ移しました`);
}
function deleteCategory(id) {
  const category = state.categories.find((item) => item.id === id); if (!category || isBookCategory(category)) return;
  const base = bookCategory(categoryBook(category));
  category.deleted = true; category.updatedAt = new Date().toISOString(); const affected = [];
  if (state.subFilter === id) state.subFilter = 'all';
  state.drafts = state.drafts.map((draft) => { if (draft.category !== id) return draft; affected.push(draft.id); return editedDraft(draft, base ? { category: base.id, categoryName: base.name } : { category: null, categoryName: '' }); });
  persistLocal(affected); changedCategories(); for (const draftId of affected) queueSave(draftId);
}
function uncategorizedDrafts() { return state.drafts.filter((draft) => !draft.category && !draft.deletedAt); }
function updateBulkCategoryControls() {
  const count = uncategorizedDrafts().length;
  $('bulkDiaryButton').textContent = `未分類${count}件を日記へ変更`;
  const ready = migrationReady() && !state.categoriesDirty && !state.categoriesWriting && !state.writes.size && !state.drafts.some((draft) => draft.pendingSync);
  $('bulkDiaryButton').disabled = state.bulkAssigning || state.bulkPurging || !ready || !count;
  $('bulkDiaryConfirmButton').disabled = $('bulkDiaryButton').disabled;
  if (!count) $('bulkDiaryConfirmation').classList.add('hidden');
  $('bulkDiaryCount').textContent = state.bulkAssigning ? 'カテゴリを変更しています…' : `ごみ箱を除く未分類の記事：${count}件。本文・タイトル・投稿状況は保持します。`;
}
function requestBulkDiaryConversion() {
  if ($('bulkDiaryButton').disabled) return;
  $('bulkDiaryConfirmation').classList.remove('hidden');
  $('bulkDiaryConfirmationMessage').textContent = `未分類の記事${uncategorizedDrafts().length}件を日記へ変更します。本文・タイトル・投稿状況は保持し、ごみ箱の記事は変更しません。`;
  $('bulkDiaryConfirmButton').focus();
}
async function convertUncategorizedToDiary() {
  if (state.bulkAssigning || !state.user || $('bulkDiaryButton').disabled || $('bulkDiaryConfirmation').classList.contains('hidden')) return;
  const targets = uncategorizedDrafts().map((draft) => draft.id);
  const diary = activeCategories().find((category) => category.name === '日記');
  if (!diary) return toast('日記カテゴリを追加してから変更してください');
  $('bulkDiaryConfirmation').classList.add('hidden');
  const session = state.session, uid = state.user.uid;
  let changed = 0, skipped = 0, failed = 0;
  state.bulkAssigning = true; updateBulkCategoryControls();
  try {
    for (const id of targets) {
      if (session !== state.session) return;
      try {
        const result = await assignUncategorizedToDiary(state.firebase, remoteDraftsRef(uid), categoriesRef(uid), id, diary);
        if (session !== state.session) return;
        if (result.updated) {
          changed++;
          state.drafts = state.drafts.map((draft) => draft.id === id && !draft.pendingSync && !state.writes.has(id) ? result.draft : draft);
          persistLocal([id]);
        } else skipped++;
      } catch (error) { failed++; console.error('Category conversion failed:', error.code || error.name); }
      $('bulkDiaryResult').textContent = `${changed}件変更済み／${targets.length}件`;
    }
  } finally {
    if (session === state.session) {
      state.bulkAssigning = false; renderList(); renderCategoryOptions(); refreshSyncStatus();
      $('bulkDiaryResult').textContent = `${changed}件を日記へ変更しました。${skipped ? `対象外になった記事${skipped}件は変更していません。` : ''}${failed ? `${failed}件は変更できませんでした。同期を確認して再試行してください。` : ''}`;
      toast(failed ? '一部の記事を変更できませんでした' : `${changed}件を日記へ変更しました`);
    }
  }
}
function updateStorageUi() { $('storageDescription').textContent = 'Googleアカウントごとにこの端末へ保存し、Firestoreへ同期します。'; $('storageLocation').value = 'この端末 + Firestore'; }
function migrationReady() { return Boolean(state.user && state.remoteReady && state.categoriesReady && navigator.onLine && !state.draftListenerFailed && !state.categoryListenerFailed); }
function legacyPlan() {
  return planLegacyImport(readArray(LEGACY_KEYS.drafts), readArray(LEGACY_KEYS.categories), state.serverDrafts, state.serverCategories);
}
function updateMigrationPanel() {
  try {
    const drafts = readArray(LEGACY_KEYS.drafts), categories = readArray(LEGACY_KEYS.categories);
    const exists = Boolean(state.user && (drafts.length || categories.length));
    const ready = migrationReady();
    const plan = ready ? planLegacyImport(drafts, categories, state.serverDrafts, state.serverCategories) : null;
    const pending = plan ? plan.newCount + plan.changedCount + plan.categoriesToImport.length > 0 : true;
    const available = exists && !state.legacyImported && pending;
    $('migrationPanel').classList.toggle('hidden', !available);
    $('legacyNotice').classList.toggle('hidden', !available);
    $('legacyDetails').classList.toggle('hidden', !exists);
    if (available && ready && !state.legacyReviewShown) { $('legacyDetails').open = true; state.legacyReviewShown = true; }
    $('migrateLocalButton').disabled = !ready;
    $('legacyDetailsSummary').textContent = `この端末の旧データを確認（記事${drafts.length}件・カテゴリ${categories.length}件）`;
    const message = !ready
      ? 'この端末の旧データをクラウドと照合しています。オンラインで同期を確認してから取り込めます。'
      : state.legacyImported
        ? 'このブラウザでは取り込み済み、または案内を確認済みです。下の一覧は残してある旧データのタイトルです。'
        : !pending
          ? `記事${plan.matchedCount}件とカテゴリはクラウドに同じデータがあります。再取り込みは不要です。旧データはこの端末に保持しています。`
          : `この端末だけに残る記事${plan.newCount}件、クラウドと内容が異なる記事${plan.changedCount}件、追加のカテゴリ${plan.categoriesToImport.length}件があります。「この端末の旧データを確認」のタイトル一覧を確認してください。内容の異なる記事は別の下書きとして残し、旧データも消しません。`;
    $('migrationMessage').textContent = message; $('legacyDetailsMessage').textContent = message;
    $('legacyNoticeMessage').textContent = !ready ? 'この端末の旧データをクラウドと照合しています。' : plan.newCount + plan.changedCount > 0 ? 'この端末の旧データに、未取り込みまたは内容の異なる記事があります。設定でタイトルを確認できます。' : 'この端末に未取り込みの旧カテゴリがあります。設定で件数を確認できます。';
    const labels = { matched: 'クラウドに同じ内容', new: 'この端末だけの記事', changed: '内容に違い・別記事として保存' };
    const entries = plan?.entries || drafts.map((raw) => ({ draft: normalizeDraft(raw), kind: null }));
    $('legacyDraftList').innerHTML = entries.map((entry) => `<li><span>${escapeHtml(entry.draft.title)}</span><small>${state.legacyImported ? '取り込み元の旧データ' : labels[entry.kind] || '照合待ち'}</small></li>`).join('') || '<li>旧形式の記事はありません。</li>';
  } catch { for (const id of ['migrationPanel', 'legacyNotice', 'legacyDetails']) $(id).classList.add('hidden'); toast('旧形式データを読み込めませんでした。元データは保持しています'); }
}
function migrateLocal() {
  if (!state.user || state.storageReadFailed) return;
  if (!migrationReady()) return toast('オンラインでクラウドとの照合が終わってから取り込んでください');
  try {
    const plan = legacyPlan();
    if (!plan.newCount && !plan.changedCount && !plan.categoriesToImport.length) { updateMigrationPanel(); return toast('クラウドに同じデータがあります。再取り込みは不要です'); }
    if (!confirm(`新規記事${plan.newCount}件、内容の異なる記事${plan.changedCount}件、カテゴリ${plan.categoriesToImport.length}件を現在のGoogleアカウントへ取り込みます。ご自身のデータであることを確認しましたか？既存の記事は上書きせず、旧データも保持します。`)) return;
    const legacyCategories = plan.categoriesToImport;
    // Keep legacy IDs referenced by existing journals. Hide unused duplicate
    // defaults rather than showing two identically named options after upgrade.
    const now = new Date().toISOString();
    state.categories = state.categories.map((category) =>
      ['journal-diary', 'journal-note'].includes(category.id)
      && !state.drafts.some((draft) => draft.category === category.id)
      && legacyCategories.some((legacy) => !legacy.deleted && legacy.name === category.name)
        ? { ...category, deleted: true, updatedAt: now } : category);
    state.categories = mergeCategories(state.categories, legacyCategories);
    for (const entry of plan.entries.filter((item) => item.kind !== 'matched')) {
      const draft = entry.draft;
      const current = state.drafts.find((item) => item.id === draft.id);
      if (current && current.title === draft.title && current.body === draft.body && current.category === draft.category) continue;
      state.drafts.push(editedDraft(draft, { id: current || state.purgedIds.has(draft.id) ? crypto.randomUUID() : draft.id, baseVersion: null, title: current ? `${draft.title}（旧データ）` : draft.title, categoryName: categoryName(draft.category, draft.categoryName) }));
    }
    state.legacyImported = true; state.categoriesDirty = true;
    if (!persistLocal()) { state.legacyImported = false; return toast('端末に保存できません。旧データは保持しています'); }
    renderList(); updateMigrationPanel(); retrySync(); toast('旧データを取り込みました');
  } catch { toast('旧データの取り込みに失敗しました。元データは保持しています'); }
}
function dismissLegacyNotice() {
  if (!state.user || !confirm('記事は取り込まず、このブラウザの案内を閉じます。旧データは保持され、設定の「この端末の旧データを確認」からタイトルを確認できます。閉じますか？')) return;
  state.legacyImported = true;
  if (!persistLocal([])) state.legacyImported = false;
  updateMigrationPanel();
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
}
function localDateTimeValue(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function closeCreatedAtEditor() {
  state.createdAtEditorId = null;
  $('createdAtForm').hidden = true;
  $('editCreatedAtButton').setAttribute('aria-expanded', 'false');
}
function openCreatedAtEditor() {
  const draft = currentDraft();
  if (!draft || draft.deletedAt || !state.user || state.view !== 'editor' || state.editorDraftId !== draft.id) return;
  state.createdAtEditorId = draft.id;
  $('createdAtInput').value = localDateTimeValue(draft.createdAt);
  $('createdAtForm').hidden = false;
  $('editCreatedAtButton').setAttribute('aria-expanded', 'true');
  $('createdAtInput').focus();
}
function saveCreatedAt(event) {
  event.preventDefault();
  let draft = currentDraft();
  if (!draft || draft.deletedAt || !state.user || state.view !== 'editor' || state.editorDraftId !== draft.id || state.createdAtEditorId !== draft.id) return;
  const value = $('createdAtInput').value;
  const date = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || localDateTimeValue(value) !== value || Number.isNaN(date.getTime())) {
    toast('有効な作成日時を入力してください'); $('createdAtInput').focus(); return;
  }
  // Opening and saving without a change preserves existing seconds/milliseconds.
  if (value === localDateTimeValue(draft.createdAt)) { closeCreatedAtEditor(); return; }
  const id = draft.id;
  finishComposition(); scheduleSave(); draft = currentDraft();
  if (!draft || draft.id !== id || draft.deletedAt || state.view !== 'editor' || state.createdAtEditorId !== id) return;
  const changed = editedDraft(draft, { createdAt: date.toISOString() });
  state.drafts = state.drafts.map((item) => item.id === draft.id ? changed : item);
  const saved = persistLocal([draft.id]);
  closeCreatedAtEditor(); updateDraftTimestamps(); renderList(); refreshSyncStatus();
  if (saved) queueSave(draft.id);
  $('editCreatedAtButton').focus();
  toast(saved ? '作成日時を変更しました' : '端末に保存できません。同期せず変更を保持しています');
}
function updateDraftTimestamps(draft = currentDraft()) {
  if (state.createdAtEditorId && (state.createdAtEditorId !== draft?.id || draft?.deletedAt)) closeCreatedAtEditor();
  for (const [id, text] of [['createdAtDisplay', `作成日 ${formatDateTime(draft?.createdAt)}`], ['updatedAtDisplay', `更新日 ${formatDateTime(draft?.updatedAt)}`]]) {
    if ($(id).textContent !== text) $(id).textContent = text;
  }
}
function updatePreview() { $('characterCount').textContent = `${Array.from(bodyInput.value).length}文字`; state.previewDirty = true; if (state.mode !== 'edit' && state.view === 'editor') renderPreview(); }
function renderPreview() { if (!state.previewDirty) return; $('preview').innerHTML = bodyInput.value.trim() ? markdownToHtml(bodyInput.value) : '<p class="placeholder">本文を入力すると、ここにプレビューが表示されます。</p>'; state.previewDirty = false; showPreviewImages(); }
function loadImage(id) {
  if (!imageCache.has(id)) {
    if (!state.user || !imageStore.ready()) return Promise.resolve(null);
    const uid = state.user.uid;
    const loading = imageStore.get(id).then((record) => typeof record?.data === 'string' && record.data.startsWith('data:image/') ? record.data : null)
      .catch((error) => { console.error('Image load failed:', error.code || error.name); return null; })
      .then((url) => { if (!url && imageCache.get(id) === loading) imageCache.delete(id); return state.user?.uid === uid ? url : null; });
    imageCache.set(id, loading);
  }
  return imageCache.get(id);
}
function showPreviewImages() {
  for (const figure of $('preview').querySelectorAll?.('[data-journal-image]') || []) {
    const id = figure.dataset.journalImage;
    void loadImage(id).then((url) => {
      if (!figure.isConnected) return;
      const status = figure.querySelector('.journal-image-status');
      if (url) { figure.querySelector('img').src = url; figure.classList.add('loaded'); if (status) status.textContent = ''; }
      else { figure.classList.add('failed'); if (status) status.textContent = navigator.onLine ? '画像を読み込めませんでした' : 'オフラインのため画像を表示できません'; }
    });
  }
}
// 端末で縮小してJPEGにする。1枚がFirestoreの上限（1MiB）に収まるまで画質と大きさを下げる。
async function shrinkImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => { const element = new Image(); element.onload = () => resolve(element); element.onerror = () => reject(new Error('Unreadable image')); element.src = url; });
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!width || !height) throw new Error('Unreadable image');
    let scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(width, height));
    for (let attempt = 0; attempt < 6; attempt++, scale *= 0.75) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.82, 0.7, 0.6]) {
        const data = canvas.toDataURL('image/jpeg', quality);
        if (data.startsWith('data:image/jpeg') && data.length <= IMAGE_MAX_DATA_LENGTH) return { data, width: canvas.width, height: canvas.height };
      }
    }
    throw new Error('Image too large');
  } finally { URL.revokeObjectURL(url); }
}
async function addImages(files) {
  const images = Array.from(files || []).filter((file) => file?.type?.startsWith('image/'));
  if (!images.length) return;
  const draft = currentDraft();
  if (!draft || draft.deletedAt || state.view !== 'editor' || state.editorDraftId !== draft.id) return;
  if (!state.user || !navigator.onLine || !imageStore.ready()) return toast('画像はオンラインでログイン中に追加できます');
  if (state.imageUploading) return toast('画像を保存しています。終わってからもう一度お試しください');
  state.imageUploading = true; toast(`画像を保存しています（${images.length}枚）…`);
  const session = state.session, added = []; let failed = 0;
  try {
    for (const file of images) {
      try {
        const shrunk = await shrinkImage(file), id = crypto.randomUUID();
        await imageStore.put(id, { kind: 'journalImage', data: shrunk.data, width: shrunk.width, height: shrunk.height, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
        if (session !== state.session) return;
        imageCache.set(id, Promise.resolve(shrunk.data)); added.push(imageMarkdown(id));
      } catch (error) { failed++; console.error('Image upload failed:', error.code || error.name || error.message); }
    }
    if (session !== state.session) return;
    if (added.length) insertImages(draft.id, added.join('\n\n'));
    toast(failed ? `${added.length}枚を追加しました。${failed}枚は保存できませんでした` : `画像を${added.length}枚追加しました`);
  } finally { if (session === state.session) state.imageUploading = false; }
}
// 保存中に別の記事へ移っていたら、その記事の末尾に入れる。
function insertImages(id, markdown) {
  if (state.view === 'editor' && state.editorDraftId === id && state.currentId === id) {
    const edit = imageInsertion(bodyInput.value, bodyInput.selectionStart, bodyInput.selectionEnd, markdown);
    return applyEdit(edit.text, edit.start, edit.end);
  }
  const draft = state.drafts.find((item) => item.id === id && !item.deletedAt); if (!draft) return;
  const body = draft.body + imageInsertion(draft.body, draft.body.length, draft.body.length, markdown).text;
  state.drafts = state.drafts.map((item) => item.id === id ? editedDraft(item, { body }) : item);
  persistLocal([id]); refreshSyncStatus(); queueSave(id); renderList();
}
async function saveImage(id) {
  const url = await loadImage(id);
  if (!url) return toast('画像を読み込めませんでした');
  const [head, base64] = url.split(','), type = head.match(/^data:([^;]+)/)?.[1] || 'image/jpeg';
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  downloadFile(bytes, `journal-image-${stamp}.${type === 'image/png' ? 'png' : 'jpg'}`, type);
}
function snapshot() { return { value: bodyInput.value, start: bodyInput.selectionStart, end: bodyInput.selectionEnd, scrollTop: bodyInput.scrollTop }; }
function updateHistoryButtons() { $('undoButton').disabled = state.historyIndex <= 0; $('redoButton').disabled = state.historyIndex >= state.history.length - 1; }
function resetHistory() { state.history = [snapshot()]; state.historyIndex = 0; updateHistoryButtons(); }
function recordHistory() {
  const next = snapshot(); if (state.history[state.historyIndex]?.value === next.value) return;
  state.history.splice(state.historyIndex + 1); state.history.push(next); if (state.history.length > 100) state.history.shift();
  state.historyIndex = state.history.length - 1; updateHistoryButtons();
}
function restoreHistory(index) {
  const item = state.history[index]; if (!item) return;
  bodyInput.value = item.value; bodyInput.setSelectionRange(item.start, item.end); bodyInput.scrollTop = item.scrollTop;
  state.historyIndex = index; updatePreview(); scheduleSave(); updateHistoryButtons(); bodyInput.focus({ preventScroll: true });
}
/* ---- テンプレート（利用者が差し替えられる） ----
   端末に保存し、ログイン中はFirestore（blogEditorMigrations/journalTemplatesV1）にも保存して端末間で揃える。 */
function readLocalTemplates() {
  try { const saved = JSON.parse(localStorage.getItem(TEMPLATE_KEY) || 'null'); return normalizeTemplates(saved?.templates); } catch { return null; }
}
function currentTemplates() { return resolveTemplates(state.customTemplates); }
function templateRef(uid = state.user.uid) { return state.firebase.doc(state.db, 'users', uid, 'blogEditorMigrations', TEMPLATE_DOC_ID); }
function saveTemplates(list) {
  state.customTemplates = list === null ? null : normalizeTemplates(list);
  const updatedAt = new Date().toISOString();
  try { localStorage.setItem(TEMPLATE_KEY, JSON.stringify({ templates: state.customTemplates, updatedAt })); } catch {}
  state.templatesUpdatedAt = updatedAt;
  if (state.firebaseReady && state.user && state.firebase?.setDoc) {
    const uid = state.user.uid;
    state.firebase.setDoc(templateRef(uid), { kind: 'journalTemplates', templates: state.customTemplates, updatedAt, schemaVersion: SCHEMA_VERSION })
      .catch(() => toast('テンプレートはこの端末に保存しました（同期は失敗しました）'));
  }
}
async function loadRemoteTemplates() {
  if (!state.firebaseReady || !state.user || !state.firebase?.getDoc) return;
  const uid = state.user.uid;
  try {
    const snapshot = await state.firebase.getDoc(templateRef(uid));
    if (state.user?.uid !== uid || !snapshot.exists()) return;
    const data = snapshot.data(), remote = data.templates === null ? null : normalizeTemplates(data.templates);
    if (data.templates !== null && remote === null) return;
    let localAt = ''; try { localAt = JSON.parse(localStorage.getItem(TEMPLATE_KEY) || '{}').updatedAt || ''; } catch {}
    if (String(data.updatedAt || '') < localAt) return;
    state.customTemplates = remote; state.templatesUpdatedAt = data.updatedAt;
    try { localStorage.setItem(TEMPLATE_KEY, JSON.stringify({ templates: remote, updatedAt: data.updatedAt })); } catch {}
    if (!state.templateEdit && !$('templatePanel').classList.contains('hidden')) renderTemplatePanel();
  } catch (error) { console.error('Template load failed:', error.code || error.name); }
}
function findTemplate(id) { return currentTemplates().find((template) => template.id === id); }
function closeTemplatePanel(focus = false) {
  $('templatePanel').classList.add('hidden'); $('templateButton').setAttribute('aria-expanded', 'false'); state.pendingTemplateId = null; state.templateStart = false; state.templateEdit = null;
  if (focus) $('templateButton').focus();
}
function templateHost() { return $(state.templateEditHost === 'settings' ? 'templateSettingsPanel' : 'templatePanel'); }
function renderTemplateEditor() {
  const rows = state.templateEdit.map((template, index) => `<li class="template-edit-item" data-template-index="${index}"><input class="template-edit-label" type="text" maxlength="60" value="${escapeHtml(template.label)}" aria-label="テンプレートの名前" placeholder="テンプレートの名前" /><textarea class="template-edit-body" rows="8" aria-label="テンプレートの本文" placeholder="本文">${escapeHtml(template.body)}</textarea><button type="button" class="small-button delete" data-template-remove="${index}">このテンプレートを削除</button></li>`).join('');
  templateHost().innerHTML = `<div class="template-head"><strong>テンプレートを編集</strong></div>`
    + `<p class="template-message">名前と本文を自由に書き換えられます。保存すると、ほかの端末にも反映されます。</p>`
    + `<ul class="template-list template-edit-list">${rows || '<li class="template-message">テンプレートがありません。「追加」で作れます。</li>'}</ul>`
    + `<div class="template-actions"><button type="button" class="small-button" data-template-add${state.templateEdit.length >= TEMPLATE_LIMIT ? ' disabled' : ''}>テンプレートを追加</button><button type="button" class="small-button" data-template-reset>標準に戻す</button></div>`
    + `<div class="template-actions template-edit-actions"><button type="button" class="primary-button" data-template-save>保存する</button><button type="button" class="secondary-button" data-template-edit-cancel>やめる</button></div>`;
}
function collectTemplateEdits() {
  const items = [...(templateHost().querySelectorAll?.('[data-template-index]') || [])];
  if (items.length === state.templateEdit.length) items.forEach((item, index) => { state.templateEdit[index] = { ...state.templateEdit[index], label: item.querySelector('.template-edit-label').value, body: item.querySelector('.template-edit-body').value }; });
}
function openTemplateEditor(host = 'panel') {
  state.templateEditHost = host; if (host === 'settings') { templateHost().classList.remove('hidden'); $('openTemplateSettingsButton').hidden = true; }
  state.pendingTemplateId = null; state.templateEdit = currentTemplates().map((template) => ({ ...template })); renderTemplateEditor(); templateHost().querySelector?.('.template-edit-label')?.focus();
}
function finishTemplateEdit() {
  const host = state.templateEditHost; state.templateEdit = null; state.templateEditHost = 'panel';
  if (host === 'settings') { $('templateSettingsPanel').classList.add('hidden'); $('templateSettingsPanel').innerHTML = ''; $('openTemplateSettingsButton').hidden = false; }
  else renderTemplatePanel();
}
function handleTemplateEdit(button) {
  if (button.hasAttribute('data-template-save')) {
    collectTemplateEdits();
    const list = state.templateEdit.map((template) => ({ ...template, label: template.label.trim() || '名前なし' }));
    saveTemplates(list); finishTemplateEdit(); toast('テンプレートを保存しました'); return;
  }
  if (button.hasAttribute('data-template-edit-cancel')) { finishTemplateEdit(); return; }
  collectTemplateEdits();
  if (button.hasAttribute('data-template-add')) { if (state.templateEdit.length < TEMPLATE_LIMIT) state.templateEdit.push({ id: crypto.randomUUID(), label: '', body: '' }); renderTemplateEditor(); templateHost().querySelectorAll?.('.template-edit-label')?.[state.templateEdit.length - 1]?.focus(); return; }
  if (button.dataset.templateRemove !== undefined) { if (confirm('このテンプレートを削除しますか？（「保存する」を押すまで確定しません）')) { state.templateEdit.splice(Number(button.dataset.templateRemove), 1); renderTemplateEditor(); } return; }
  if (button.hasAttribute('data-template-reset')) { if (confirm('テンプレートを標準の内容に戻しますか？（「保存する」を押すまで確定しません）')) { state.templateEdit = templateOptions(); renderTemplateEditor(); } }
}
function renderTemplatePanel() {
  if (state.templateEdit) return renderTemplateEditor();
  const panel = $('templatePanel'), pending = state.pendingTemplateId && findTemplate(state.pendingTemplateId);
  if (pending) {
    panel.innerHTML = `<p class="template-message">本文に文字があります。「${escapeHtml(pending.label)}」のテンプレートを本文の末尾に追加しますか？</p><div class="template-actions"><button type="button" class="primary-button" data-template-append="${escapeHtml(pending.id)}">末尾に追加する</button><button type="button" class="secondary-button" data-template-cancel>やめる</button></div>`;
    return;
  }
  const start = state.templateStart;
  const choices = currentTemplates().map((template) => `<li><button type="button" class="template-choice" data-template-id="${escapeHtml(template.id)}">${escapeHtml(template.label)}</button></li>`).join('');
  panel.innerHTML = `<div class="template-head"><strong>${start ? '書き方を選ぶ' : 'テンプレートを選ぶ'}</strong><span class="template-head-actions"><button type="button" class="small-button" data-template-edit>編集</button><button type="button" class="small-button" data-template-close>閉じる</button></span></div>`
    + `<ul class="template-list">${start ? '<li><button type="button" class="template-choice" data-template-blank>白紙</button></li>' : ''}${choices}</ul>`;
}
function openTemplatePanel() {
  if (!state.user || state.view !== 'editor') return;
  const panel = $('templatePanel');
  if (!panel.classList.contains('hidden')) return closeTemplatePanel(true);
  state.pendingTemplateId = null; state.templateStart = false; state.templateEdit = null; state.templateEditHost = 'panel'; renderTemplatePanel();
  panel.classList.remove('hidden'); $('templateButton').setAttribute('aria-expanded', 'true');
}
function openStartPanel() {
  const panel = $('templatePanel');
  if (document.activeElement === bodyInput) bodyInput.blur();
  updateTypingFocus(false);
  state.pendingTemplateId = null; state.templateStart = true; state.templateEdit = null; renderTemplatePanel();
  panel.classList.remove('hidden'); $('templateButton').setAttribute('aria-expanded', 'true');
  panel.querySelector?.('[data-template-blank]')?.focus();
}
function insertTemplate(id) {
  const template = findTemplate(id); if (!template) return;
  finishComposition();
  if (state.templateStart && !isNoteDraft({ category: categorySelect.value || null, categoryName: '' }, state.categories)) {
    const note = bookCategory('note');
    if (note) { categorySelect.value = note.id; updateNoteStatusControls(); }
  }
  const result = applyTemplateText(bodyInput.value, template.body);
  bodyInput.value = result.text; bodyInput.setSelectionRange(result.caret, result.caret); bodyInput.scrollTop = 0;
  updatePreview(); recordHistory(); scheduleSave(); closeTemplatePanel();
  toast(result.appended ? 'テンプレートを末尾に追加しました' : 'テンプレートを読み込みました');
  bodyInput.focus({ preventScroll: true });
}
function chooseTemplate(id) {
  if (bodyInput.value.trim()) { state.pendingTemplateId = id; renderTemplatePanel(); $('templatePanel').querySelector?.('[data-template-append]')?.focus(); return; }
  insertTemplate(id);
}
function applyEdit(text, start = bodyInput.selectionStart, end = bodyInput.selectionEnd) { bodyInput.setRangeText(text, start, end, 'end'); bodyInput.focus({ preventScroll: true }); updatePreview(); recordHistory(); scheduleSave(); scheduleTypewriter(); }
function toolbar(action) {
  if (action === 'image') { $('imageFileInput').click(); return; }
  if (state.composing) return;
  if (action === 'undo') { if (state.historyIndex > 0) restoreHistory(state.historyIndex - 1); return; }
  if (action === 'redo') { if (state.historyIndex < state.history.length - 1) restoreHistory(state.historyIndex + 1); return; }
  const start = bodyInput.selectionStart, end = bodyInput.selectionEnd;
  if (action === 'linebreak' || action === 'paragraph') return applyEdit(action === 'linebreak' ? '  \n' : '\n\n');
  if (['heading', 'subheading', 'bullet', 'number', 'quote'].includes(action)) { const edit = blockEdit(bodyInput.value, start, end, action); return applyEdit(edit.text, edit.start, edit.end); }
  if (action === 'rule') return applyEdit('\n\n---\n\n');
  const selected = bodyInput.value.slice(start, end);
  if (action === 'bold') applyEdit(`**${selected || '太字'}**`, start, end);
  if (action === 'link') { applyEdit(`[${selected || 'リンク文字'}](https://example.com)`, start, end); const urlStart = start + (selected || 'リンク文字').length + 3; bodyInput.setSelectionRange(urlStart, urlStart + 'https://example.com'.length); }
}
function setEditorMode(mode, persist = true) {
  if (!['edit', 'preview', 'split'].includes(mode)) mode = 'edit';
  if (isCompactEditor() && mode === 'split') mode = 'edit';
  state.mode = mode; $('workspace').className = `workspace mode-${mode}`; $('editorView').classList.toggle('single-mode', mode !== 'split');
  for (const [id, value] of [['editTab', 'edit'], ['previewTab', 'preview'], ['splitTab', 'split']]) { $(id).classList.toggle('active', value === mode); $(id).setAttribute('aria-selected', String(value === mode)); }
  if (mode !== 'edit') renderPreview(); if (persist) { try { localStorage.setItem(VIEW_KEY, mode); } catch {} }
  closeMore(); updateToolbarVisibility();
}
function showView(view) {
  if (!state.user || state.bulkAssigning || state.bulkPurging) return;
  if (view !== 'editor') finishComposition();
  state.listTagEditor = null; closeCreatedAtEditor();
  $('bulkDiaryConfirmation').classList.add('hidden');
  if (view !== 'settings' && state.templateEdit && state.templateEditHost === 'settings') finishTemplateEdit();
  state.view = view; for (const name of ['home', 'editor', 'list', 'settings']) $(`${name}View`).classList.toggle('hidden', name !== view);
  $('homeNavButton').classList.toggle('active', view === 'home');
  $('draftsButton').classList.toggle('active', view === 'list'); $('settingsButton').classList.toggle('active', view === 'settings');
  if (view === 'home') renderHome();
  if (view === 'list') renderList(); if (view === 'settings') { renderCategoryManageList(); updateMigrationPanel(); }
  closeMore(); updateToolbarVisibility();
}
// 記事一覧を開く。book は 'diary'・'note'・'all'（すべて）。省略すると今の入口のまま。
function openJournalList(book = state.categoryFilter, { trash = false } = {}) {
  if (!state.user || state.bulkAssigning || state.bulkPurging) return;
  finishComposition();
  if (!['all', ...BOOKS].includes(book)) book = 'all';
  state.showTrash = trash; state.listTagEditor = null;
  state.searchQuery = ''; $('searchInput').value = '';
  if (state.categoryFilter !== book) state.subFilter = 'all';
  state.categoryFilter = book; state.noteStatusFilter = 'all';
  if (state.subFilter !== 'all' && state.subFilter !== 'none' && !bookSubcategories(state.categories, book).some((category) => category.id === state.subFilter)) state.subFilter = 'all';
  state.selectedTrash.clear(); cancelPurge(false); $('purgeResult').textContent = '';
  showView('list');
}
function openHome() {
  if (!state.user || state.bulkAssigning || state.bulkPurging) return;
  finishComposition();
  state.showTrash = false; state.listTagEditor = null; state.selectedTrash.clear(); cancelPurge(false); $('purgeResult').textContent = '';
  showView('home');
}
function renderHome() {
  const active = state.drafts.filter((draft) => !draft.deletedAt);
  $('bookCards').innerHTML = BOOKS.map((book) => {
    const drafts = active.filter((draft) => draftBook(draft, state.categories) === book);
    const latest = drafts.reduce((value, draft) => (Date.parse(draft.updatedAt) || 0) > (Date.parse(value) || 0) ? draft.updatedAt : value, '');
    const subs = bookSubcategories(state.categories, book);
    const extra = book === 'note' ? `<span class="book-meta">未投稿 ${drafts.filter((draft) => draft.noteStatus !== 'published').length}件</span>` : '';
    const chips = subs.length ? `<span class="book-subs">${subs.slice(0, 6).map((category) => `<span>${escapeHtml(category.name)}</span>`).join('')}${subs.length > 6 ? `<span>ほか${subs.length - 6}</span>` : ''}</span>` : '';
    return `<article class="book-card" data-book-kind="${book}"><button class="book-open" type="button" data-open-book="${book}" aria-label="${BOOK_LABELS[book]}を開く（${drafts.length}件）"><span class="book-name">${BOOK_LABELS[book]}</span><span class="book-count">${drafts.length}<small>件</small></span><span class="book-meta">${latest ? `最終更新 ${formatDateTime(latest)}` : 'まだ記事はありません'}</span>${extra}${chips}</button><button class="primary-button book-new" type="button" data-new-book="${book}" aria-label="${BOOK_LABELS[book]}を新しく書く"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>書く</button></article>`;
  }).join('');
  const trashCount = state.drafts.filter((draft) => draft.deletedAt).length;
  $('homeTrashButton').textContent = `ごみ箱（${trashCount}件）`;
  $('homeAllButton').textContent = `すべてのJournal・検索（${active.length}件）`;
}
function loadDraft(id) {
  if (state.bulkAssigning || state.bulkPurging) return;
  closeTemplatePanel();
  finishComposition();
  const draft = state.drafts.find((item) => item.id === id && !item.deletedAt); if (!draft) return;
  state.currentId = state.editorDraftId = id; titleInput.value = isUntitledTitle(draft.title) ? '' : draft.title; bodyInput.value = draft.body;
  renderCategoryOptions(draft.category); updatePreview(); updateDraftTimestamps(draft); resetHistory(); persistLocal([]); showView('editor'); bodyInput.focus({ preventScroll: true });
}
function ensureStandardCategories(now = new Date().toISOString()) {
  let categoriesChanged = false;
  for (const standard of standardCategories()) {
    if (activeCategories().some((category) => category.name === standard.name)) continue;
    const existing = state.categories.find((category) => category.id === standard.id);
    if (existing && existing.name === standard.name) Object.assign(existing, { deleted: false, updatedAt: now, order: standard.order });
    else state.categories.push({ ...standard, id: existing ? crypto.randomUUID() : standard.id, updatedAt: now });
    categoriesChanged = true;
  }
  if (categoriesChanged) { state.categoriesDirty = true; renderCategoryOptions(); renderCategoryManageList(); void syncCategories(); }
  return categoriesChanged;
}
// 今いる場所から、新しい記事を入れる入口を決める。ホームなどでは日記。
function contextBook() {
  if (state.view === 'list' && BOOKS.includes(state.categoryFilter) && !state.showTrash) return state.categoryFilter;
  if (state.view === 'editor' && currentDraft()) return draftBook(currentDraft(), state.categories);
  return 'diary';
}
function newDraft(book = contextBook()) {
  if (!state.user || state.bulkAssigning || state.bulkPurging) return;
  if (!BOOKS.includes(book)) book = 'diary';
  finishComposition(); setEditorMode('edit');
  const now = new Date().toISOString();
  ensureStandardCategories(now);
  // 一覧でカテゴリを絞り込んでいれば、そのカテゴリに入れる。
  const sub = state.view === 'list' && state.categoryFilter === book && bookSubcategories(state.categories, book).find((category) => category.id === state.subFilter);
  const target = sub || bookCategory(book);
  if (BOOKS.includes(book)) { state.categoryFilter = book; if (!sub) state.subFilter = 'all'; }
  const draft = editedDraft(normalizeDraft({ id: crypto.randomUUID(), title: UNTITLED_TITLE, body: '', category: target.id, categoryName: target.name, noteStatus: 'unpublished', createdAt: now, updatedAt: now }), {});
  state.drafts.unshift(draft); state.currentId = state.editorDraftId = draft.id; titleInput.value = bodyInput.value = '';
  renderCategoryOptions(draft.category); updatePreview(); updateDraftTimestamps(draft); resetHistory(); persistLocal([draft.id]); refreshSyncStatus(); queueSave(draft.id); showView('editor');
  if (book === 'note') openStartPanel();
}
/* 以前のカテゴリ「テンプレート」が残っていれば、サーバーの記事とカテゴリを読み終えてから一度だけ片付ける。 */
function retireOldTemplateCategory() {
  if (!migrationReady() || state.storageReadFailed || state.bulkAssigning || state.bulkPurging || state.composing) return;
  if (!state.categories.some((category) => category.id === RETIRED_TEMPLATE_CATEGORY_ID && !category.deleted)) return;
  ensureStandardCategories();
  const note = activeCategories().find((category) => category.name === 'note用');
  const result = retireTemplateCategory(state.drafts, state.categories, note); if (!result) return;
  state.drafts = result.drafts; state.categories = result.categories;
  if (state.currentId && result.changedIds.includes(state.currentId)) {
    const draft = currentDraft();
    if (draft && !draft.deletedAt) renderCategoryOptions(draft.category);
    else if (state.view === 'editor') openJournalList();
  }
  if (state.categoryFilter !== 'all' && !['diary', 'note'].includes(state.categoryFilter)) state.categoryFilter = 'all';
  persistLocal(result.changedIds); changedCategories(); for (const id of result.changedIds) queueSave(id);
}
function setListSubFilter(value) {
  if (!BOOKS.includes(state.categoryFilter)) return;
  if (value !== 'all' && value !== 'none' && !bookSubcategories(state.categories, state.categoryFilter).some((category) => category.id === value)) return;
  state.listTagEditor = null; state.subFilter = value; renderList();
}
function setListNoteFilter(value) {
  if (state.categoryFilter !== 'note' || !['all', 'unpublished', 'published'].includes(value)) return;
  state.listTagEditor = null;
  state.noteStatusFilter = value; renderList();
}
function renderListFilters() {
  const book = BOOKS.includes(state.categoryFilter) ? state.categoryFilter : null;
  const subs = book ? bookSubcategories(state.categories, book) : [];
  if (state.subFilter !== 'all' && state.subFilter !== 'none' && !subs.some((category) => category.id === state.subFilter)) state.subFilter = 'all';
  const button = (value, label) => `<button type="button" data-sub-filter="${escapeHtml(value)}" aria-pressed="${state.subFilter === value}">${escapeHtml(label)}</button>`;
  $('listSubFilters').innerHTML = subs.length ? '<span class="filter-label">カテゴリ</span>' + button('all', 'すべて') + subs.map((category) => button(category.id, category.name)).join('') + button('none', '分類なし') : '';
  $('listSubFilters').classList.toggle('hidden', !subs.length);
  $('listFilters').classList.toggle('hidden', state.showTrash || (!subs.length && book !== 'note'));
  $('listNoteFilters').classList.toggle('hidden', book !== 'note');
  for (const [id, value] of [['filterNoteAll', 'all'], ['filterUnpublished', 'unpublished'], ['filterPublished', 'published']]) $(id).setAttribute('aria-pressed', String(state.noteStatusFilter === value));
}
function draftTitleMarkup(draft) {
  const title = escapeHtml(draftDisplayTitle(draft).title);
  return state.showTrash ? `<span class="draft-title">${title}</span>` : `<button class="draft-title draft-title-button" type="button" data-edit="${escapeHtml(draft.id)}" title="記事を編集">${title}</button>`;
}
function draftDisplayTitle(draft) {
  const title = displayTitle(draft.title), suffix = title.match(/(?:（(?:競合コピー|復元)）)+$/u);
  if (!suffix || suffix.index === 0) return { title, labels: [] };
  return { title: title.slice(0, suffix.index), labels: [...new Set(Array.from(suffix[0].matchAll(/（(競合コピー|復元)）/gu), (match) => match[1]))] };
}
function draftStateMarkup(draft) {
  return draftDisplayTitle(draft).labels.map((label) => `<span class="article-state-badge">${label}</span>`).join('');
}
function draftAccessibleTitle(draft) {
  const display = draftDisplayTitle(draft);
  return display.title + (display.labels.length ? `（${display.labels.join('・')}）` : '');
}
function listTagId(id, kind, part) { return `list-tag-${part}-${kind}-${encodeURIComponent(id)}`; }
function listTagMarkup(draft, kind) {
  const category = kind === 'category';
  if (!category && !isNoteDraft(draft, state.categories)) return '';
  const label = category ? draftCategoryLabel(draft, BOOKS.includes(state.categoryFilter) && !state.showTrash) : noteStatusLabel(draft);
  const badge = `<span class="${category ? 'category-badge' : 'note-status-badge'}" ${category ? `data-category-kind="${categoryBadgeKind(draft)}"` : `data-note-status="${draft.noteStatus === 'published' ? 'published' : 'unpublished'}"`}>${escapeHtml(label)}`;
  if (state.showTrash) return `${badge}</span>`;
  const open = state.listTagEditor?.id === draft.id && state.listTagEditor.kind === kind;
  const selectId = listTagId(draft.id, kind, 'select');
  const disabled = state.bulkAssigning || state.bulkPurging || state.storageReadFailed;
  let options = '';
  if (open) {
    if (category) options = categoryOptionsMarkup(draft.category, draft);
    else options = `<option value="unpublished" ${draft.noteStatus !== 'published' ? 'selected' : ''}>未投稿</option><option value="published" ${draft.noteStatus === 'published' ? 'selected' : ''}>投稿済</option>`;
  }
  return `<div class="list-tag-field"><button id="${escapeHtml(listTagId(draft.id, kind, 'trigger'))}" class="list-tag-button" type="button" data-open-list-tag="${escapeHtml(draft.id)}" data-tag-kind="${kind}" title="${category ? 'カテゴリ' : '投稿状況'}を変更" aria-label="${category ? 'カテゴリ' : '投稿状況'}を変更：${escapeHtml(label)}" aria-expanded="${open}" ${open ? `aria-controls="${escapeHtml(selectId)}"` : ''} ${disabled ? 'disabled' : ''}>${badge}<svg class="tag-chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg></span></button>${open ? `<div class="list-tag-popover" role="group" aria-label="${category ? 'カテゴリ' : '投稿状況'}を変更"><select id="${escapeHtml(selectId)}" data-list-tag-select="${escapeHtml(draft.id)}" data-tag-kind="${kind}" aria-label="${escapeHtml(draftAccessibleTitle(draft))}の${category ? 'カテゴリ' : '投稿状況'}">${options}</select><button class="secondary-button" type="button" data-close-list-tag="true">閉じる</button></div>` : ''}</div>`;
}
function openListTagEditor(id, kind) {
  const draft = state.drafts.find((item) => item.id === id && !item.deletedAt);
  if (!draft || !state.user || state.showTrash || state.bulkAssigning || state.bulkPurging || state.storageReadFailed || !['category', 'status'].includes(kind)) return;
  if (kind === 'status' && !isNoteDraft(draft, state.categories)) return;
  if (state.listTagEditor?.id === id && state.listTagEditor.kind === kind) return closeListTagEditor();
  state.listTagEditor = { id, kind }; renderList(); $(listTagId(id, kind, 'select'))?.focus({ preventScroll: false });
}
function focusListTag(id, kind) {
  (document.getElementById(listTagId(id, kind, 'trigger')) || $('searchInput'))?.focus({ preventScroll: true });
}
function closeListTagEditor(focus = true) {
  const editor = state.listTagEditor; state.listTagEditor = null; renderList();
  if (editor && focus) focusListTag(editor.id, editor.kind);
}
function changeListTag(id, kind, value) {
  const draft = state.drafts.find((item) => item.id === id && !item.deletedAt);
  if (!draft || !state.user || state.showTrash || state.bulkAssigning || state.bulkPurging || state.storageReadFailed || state.purgedIds.has(id)) return;
  let changes, message;
  if (kind === 'category') {
    if (value && !activeCategories().some((item) => item.id === value) && value !== draft.category) return toast('カテゴリが変更・削除されています。選択し直してください');
    if ((value || null) === draft.category) return closeListTagEditor();
    changes = { category: value || null, categoryName: value ? categoryName(value) : '' };
    message = `カテゴリを${draftCategoryLabel({ ...draft, ...changes })}に変更しました`;
  } else if (kind === 'status' && isNoteDraft(draft, state.categories) && ['unpublished', 'published'].includes(value)) {
    if (value === draft.noteStatus) return closeListTagEditor();
    changes = { noteStatus: value }; message = `投稿状況を${value === 'published' ? '投稿済' : '未投稿'}に変更しました`;
  } else return;
  state.drafts = state.drafts.map((item) => item.id === id ? editedDraft(item, changes) : item);
  state.listTagEditor = null;
  const saved = persistLocal([id]);
  if (state.currentId === id) { renderCategoryOptions(changes.category === undefined ? currentDraft().category : changes.category); updateDraftTimestamps(); }
  renderList(); refreshSyncStatus(); if (saved) queueSave(id);
  focusListTag(id, kind); toast(saved ? message : '端末に保存できません。同期せず変更を保持しています');
}
function purgeReady() {
  return migrationReady() && state.firebaseReady && !state.storageReadFailed && !state.storageFailed && !state.bulkAssigning && !state.bulkPurging && !state.writes.size && !state.drafts.some((draft) => draft.pendingSync);
}
function updateTrashControls() {
  const trashIds = new Set(state.drafts.filter((draft) => draft.deletedAt).map((draft) => draft.id));
  state.selectedTrash = new Set([...state.selectedTrash].filter((id) => trashIds.has(id)));
  const count = state.selectedTrash.size, busy = state.bulkPurging || state.bulkAssigning;
  $('trashActions').classList.toggle('hidden', !state.showTrash);
  $('trashSelectAll').checked = state.visibleTrashIds.length > 0 && state.visibleTrashIds.every((id) => state.selectedTrash.has(id));
  $('trashSelectAll').indeterminate = state.visibleTrashIds.some((id) => state.selectedTrash.has(id)) && !$('trashSelectAll').checked;
  $('trashSelectAll').disabled = busy || !state.visibleTrashIds.length;
  $('purgeSelectedButton').textContent = `選択した${count}件を完全削除`;
  $('purgeSelectedButton').disabled = !state.showTrash || !count || !purgeReady();
  $('purgeConfirmButton').disabled = !state.showTrash || !state.purgeTargets.length || !purgeReady();
  $('purgeCancelButton').disabled = busy;
  $('trashSelectionStatus').textContent = state.bulkPurging ? '完全削除しています…' : `${count}件選択中${purgeReady() ? '' : '・オンラインで同期完了後に削除できます'}`;
  if ((!state.showTrash || !count) && !state.bulkPurging) cancelPurge(false);
}
function cancelPurge(focus = true) {
  if (state.bulkPurging) return;
  state.purgeTargets = []; $('purgeConfirmation').classList.add('hidden'); $('purgeTitles').innerHTML = '';
  if (focus) $('purgeSelectedButton').focus();
}
function requestPurge() {
  if ($('purgeSelectedButton').disabled || !purgeReady()) return;
  state.purgeTargets = state.drafts.filter((draft) => draft.deletedAt && state.selectedTrash.has(draft.id))
    .map(({ id, title, deletedAt, baseVersion }) => ({ id, title, deletedAt, baseVersion }));
  if (!state.purgeTargets.length) return;
  $('purgeTitles').innerHTML = state.purgeTargets.map((draft) => `<li>${escapeHtml(displayTitle(draft.title))}</li>`).join('');
  $('purgeConfirmButton').textContent = `${state.purgeTargets.length}件を完全削除する`;
  $('purgeConfirmation').classList.remove('hidden'); updateTrashControls(); $('purgeCancelButton').focus();
}
async function purgeSelectedDrafts() {
  if ($('purgeConfirmation').classList.contains('hidden') || $('purgeConfirmButton').disabled || !purgeReady()) return;
  const targets = [...state.purgeTargets], session = state.session, uid = state.user.uid;
  let deleted = 0, missing = 0, skipped = 0, failed = 0, localFailed = 0;
  state.bulkPurging = true; renderList();
  try {
    for (const target of targets) {
      if (session !== state.session) return;
      try {
        const result = await permanentlyDeleteDraft(state.firebase, remoteDraftsRef(uid), target);
        if (session !== state.session) return;
        if (result.kind === 'deleted' || result.kind === 'missing') {
          result.kind === 'deleted' ? deleted++ : missing++;
          state.drafts = state.drafts.filter((draft) => draft.id !== target.id);
          state.serverDrafts = state.serverDrafts.filter((draft) => draft.id !== target.id);
          if (state.currentId === target.id) state.currentId = null;
          if (!removeLocalDraftRecords([target.id])) localFailed++;
        } else { skipped++; state.selectedTrash.delete(target.id); }
      } catch (error) { failed++; console.error('Permanent deletion failed:', error.code || error.name); }
      $('purgeResult').textContent = `${deleted}件完全削除済み／${targets.length}件`;
    }
  } finally {
    if (session === state.session) {
      state.bulkPurging = false; cancelPurge(false); renderList(); refreshSyncStatus();
      $('purgeResult').textContent = `${deleted}件を完全削除しました。${missing ? `すでに削除済みの${missing}件も端末から除去しました。` : ''}${skipped ? `別端末で復元・変更された${skipped}件は削除していません。確認し直してください。` : ''}${failed ? `${failed}件は削除できませんでした。元データを保持しています。` : ''}${localFailed ? 'クラウドからは削除しましたが、この端末の保存データを除去できませんでした。' : ''}`;
      $('purgeSelectedButton').focus();
    }
  }
}
function renderList() {
  const query = state.searchQuery.trim().toLowerCase();
  renderListFilters();
  $('draftList').classList.toggle('card-list', !state.showTrash);
  const sortField = state.showTrash ? 'updatedAt' : state.listSort;
  $('listSortField').hidden = state.showTrash;
  $('listSortSelect').value = state.listSort;
  $('listSortSelect').disabled = state.bulkPurging || state.bulkAssigning;
  // Pinned articles lead the list (newest pin first); trash ignores pins.
  const pinTime = (draft) => state.showTrash ? 0 : Date.parse(draft.pinnedAt) || 0;
  let drafts = state.drafts.filter((draft) => Boolean(draft.deletedAt) === state.showTrash)
    .sort((a, b) => pinTime(b) - pinTime(a) || (Date.parse(b[sortField]) || 0) - (Date.parse(a[sortField]) || 0) || a.id.localeCompare(b.id));
  if (!state.showTrash && state.categoryFilter !== 'all') drafts = drafts.filter((draft) => draftBook(draft, state.categories) === state.categoryFilter);
  if (!state.showTrash && BOOKS.includes(state.categoryFilter) && state.subFilter !== 'all') drafts = drafts.filter((draft) => (draftSubcategory(draft, state.categories) || 'none') === state.subFilter);
  if (!state.showTrash && state.categoryFilter === 'note' && state.noteStatusFilter !== 'all') drafts = drafts.filter((draft) => draft.noteStatus === state.noteStatusFilter);
  if (query) drafts = drafts.filter((draft) => [displayTitle(draft.title), draft.body, draftCategoryLabel(draft), isNoteDraft(draft, state.categories) ? noteStatusLabel(draft) : ''].some((value) => value.toLowerCase().includes(query)));
  if (state.listTagEditor && !drafts.some((draft) => draft.id === state.listTagEditor.id && !draft.deletedAt && (state.listTagEditor.kind === 'category' || isNoteDraft(draft, state.categories)))) state.listTagEditor = null;
  state.visibleTrashIds = state.showTrash ? drafts.map((draft) => draft.id) : [];
  const trashCount = state.drafts.filter((draft) => draft.deletedAt).length;
  const trashLabel = state.showTrash ? 'Journal一覧へ' : `ごみ箱（${trashCount}件）`;
  $('trashButton').setAttribute('aria-label', trashLabel); $('trashButton').setAttribute('title', trashLabel); $('trashButton').setAttribute('aria-pressed', String(state.showTrash));
  $('trashNavIcon').classList.toggle('hidden', state.showTrash);
  $('backToListIcon').classList.toggle('hidden', !state.showTrash);
  $('backToListLabel').hidden = !state.showTrash;
  $('trashButton').classList.toggle('list-back-button', state.showTrash);
  $('trashCount').textContent = String(trashCount); $('trashCount').hidden = state.showTrash || trashCount === 0;
  $('trashButton').disabled = state.bulkPurging; $('searchInput').disabled = state.bulkPurging;
  $('listTitle').textContent = state.showTrash ? 'ごみ箱' : BOOKS.includes(state.categoryFilter) ? BOOK_LABELS[state.categoryFilter] : 'すべてのJournal';
  $('listHomeButton').hidden = state.showTrash; $('listHomeButton').disabled = state.bulkPurging;
  $('listView').setAttribute('data-book', state.showTrash ? 'trash' : state.categoryFilter);
  if (state.view === 'home') renderHome();
  const orderLabel = sortField === 'updatedAt' ? '更新日の新しい順' : '作成日の新しい順';
  $('listOrderDescription').textContent = !state.showTrash && drafts.some((draft) => draft.pinnedAt) ? `ピン止めを先頭・${orderLabel}` : orderLabel;
  $('draftList').innerHTML = drafts.length ? drafts.map((draft) => `<article class="draft-row ${state.showTrash ? 'trash-row' : ''} ${draft.id === state.currentId ? 'active' : ''} ${!state.showTrash && draft.pinnedAt ? 'pinned' : ''}">${state.showTrash ? `<label class="trash-select"><input type="checkbox" data-trash-select="${escapeHtml(draft.id)}" aria-label="${escapeHtml(draftAccessibleTitle(draft))}を選択" ${state.selectedTrash.has(draft.id) ? 'checked' : ''} ${state.bulkPurging ? 'disabled' : ''} /></label>` : ''}<div><div class="draft-title-row">${draftTitleMarkup(draft)}</div><div class="draft-label-row">${draftStateMarkup(draft)}${listTagMarkup(draft, 'category')}${listTagMarkup(draft, 'status')}${draft.pendingSync ? '<span class="pending-badge">未同期</span>' : ''}</div><div class="draft-excerpt">${escapeHtml(replaceImageLines(draft.body).replace(/\n/g, ' ').trim().slice(0, 90) || '本文はまだありません。')}</div><div class="draft-dates"><span class="${sortField === 'createdAt' ? 'sort-date' : ''}">作成 ${formatDateTime(draft.createdAt)}</span><span class="${sortField === 'updatedAt' ? 'sort-date' : ''}">更新 ${formatDateTime(draft.updatedAt)}</span></div></div><div class="draft-actions">${state.showTrash ? `<button class="small-button" data-restore="${escapeHtml(draft.id)}" type="button" ${state.bulkPurging ? 'disabled' : ''}>復元</button>` : `${pinButtonMarkup(draft)}<button class="small-button delete draft-icon-button" data-delete="${escapeHtml(draft.id)}" type="button" aria-label="ごみ箱へ" title="ごみ箱へ"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg></button>`}</div></article>`).join('') : `<div class="empty">${query || (!state.showTrash && (state.categoryFilter !== 'all' || state.subFilter !== 'all')) ? 'この条件に一致するJournalはありません。' : state.showTrash ? 'ごみ箱は空です。' : '下書きはまだありません。'}</div>`;
  updateTrashControls();
}
function pinButtonId(id) { return `pin-button-${encodeURIComponent(id)}`; }
function pinButtonMarkup(draft) {
  const label = draft.pinnedAt ? 'ピン止めを外す' : 'ピン止め';
  const disabled = state.bulkAssigning || state.bulkPurging || state.storageReadFailed;
  return `<button id="${escapeHtml(pinButtonId(draft.id))}" class="small-button draft-icon-button draft-pin-button" data-pin="${escapeHtml(draft.id)}" type="button" aria-pressed="${Boolean(draft.pinnedAt)}" aria-label="${escapeHtml(draftAccessibleTitle(draft))}を${label}" title="${label}" ${disabled ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2V17h14v-1.8a2 2 0 0 0-1.1-1.8l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg></button>`;
}
// Pinning is list metadata: it syncs like a tag edit but keeps the visible
// updated date, so the trash order and the article's "更新" stay unchanged.
function togglePin(id) {
  const draft = state.drafts.find((item) => item.id === id && !item.deletedAt);
  if (!draft || !state.user || state.showTrash || state.bulkAssigning || state.bulkPurging || state.storageReadFailed || state.purgedIds.has(id)) return;
  const pinnedAt = draft.pinnedAt ? null : new Date().toISOString();
  state.drafts = state.drafts.map((item) => item.id === id ? { ...editedDraft(item, { pinnedAt }), updatedAt: item.updatedAt } : item);
  state.listTagEditor = null;
  const saved = persistLocal([id]);
  renderList(); refreshSyncStatus(); if (saved) queueSave(id);
  $(pinButtonId(id))?.focus({ preventScroll: true });
  toast(saved ? (pinnedAt ? 'ピン止めしました' : 'ピン止めを外しました') : '端末に保存できません。同期せず変更を保持しています');
}
function deleteDraft(id) {
  const draft = state.drafts.find((item) => item.id === id); if (!draft || state.bulkPurging) return;
  const now = new Date().toISOString(); state.drafts = state.drafts.map((item) => item.id === id ? editedDraft(item, { deletedAt: now }, now) : item);
  if (state.currentId === id) state.currentId = null;
  persistLocal([id]); refreshSyncStatus(); queueSave(id); renderList(); toast('ごみ箱へ移しました。ごみ箱から復元できます');
}
function restoreDraft(id) { if (state.bulkPurging || state.purgedIds.has(id)) return; state.drafts = state.drafts.map((draft) => draft.id === id ? editedDraft(draft, { deletedAt: null }) : draft); persistLocal([id]); queueSave(id); refreshSyncStatus(); renderList(); toast('Journalを復元しました'); }

async function copyMarkdown() {
  const value = exportMarkdown(titleInput.value, bodyInput.value);
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value); else if (!copyPlainTextFallback(value)) throw new Error('Clipboard unavailable');
  toast('Markdownをコピーしました');
}
function copyPlainTextFallback(value) {
  const start = bodyInput.selectionStart, end = bodyInput.selectionEnd, active = document.activeElement;
  const source = document.createElement('textarea'); source.value = value; source.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;'; document.body.append(source); source.select();
  try { return document.execCommand('copy'); } finally { source.remove(); active?.focus({ preventScroll: true }); bodyInput.setSelectionRange(start, end); }
}
function downloadFile(text, filename, type) {
  const url = URL.createObjectURL(new Blob([text], { type })), link = document.createElement('a'); link.href = url; link.download = filename;
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function download() { downloadFile(exportMarkdown(titleInput.value, bodyInput.value), `${(titleInput.value || 'untitled').replace(/[\\/:*?"<>|]/g, '_')}.md`, 'text/markdown;charset=utf-8'); }
function backup() { downloadFile(JSON.stringify({ schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), categories: state.categories, drafts: state.drafts }, null, 2), 'journal-backup.json', 'application/json;charset=utf-8'); toast('Journalとカテゴリのバックアップを保存しました'); }
let toastTimer;
function toast(message) { $('toast').textContent = message; $('toast').classList.add('visible'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('visible'), 4500); }
async function copyDiagnostic() {
  try {
    const fingerprint = async (value) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    };
    const records = (drafts) => drafts.map((draft) => [draft.id, remoteVersion(draft)]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    // Hashes compare accounts/data across browsers without disclosing article
    // text, document IDs, project settings, email addresses or user IDs.
    const report = { version: VERSION, online: navigator.onLine, status: $('syncStatus').textContent,
      serverSnapshotReceived: state.remoteReady, draftsServerConfirmed: state.draftsCurrent, categoriesServerConfirmed: state.categoriesCurrent,
      pendingDraftCount: state.drafts.filter((draft) => draft.pendingSync).length, snapshotCount: state.snapshotCount,
      localDraftCount: state.drafts.length, serverDraftCount: state.serverDrafts.length,
      localTrashCount: state.drafts.filter((draft) => draft.deletedAt).length, localPurgeMarkerCount: state.purgedIds.size,
      presenceChecks: state.presenceChecks.size, presenceError: state.presenceError, localMatchesServer: draftsMatchServer(),
    };
    const scope = [config.projectId || '', state.user?.uid || ''], local = records(state.drafts), remote = records(state.serverDrafts);
    [report.scopeFingerprint, report.localFingerprint, report.serverFingerprint] = await Promise.all([fingerprint(scope), fingerprint(local), fingerprint(remote)]);
    const text = JSON.stringify(report, null, 2);
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text); else if (!copyPlainTextFallback(text)) throw new Error();
    toast('診断情報をコピーしました');
  } catch { toast('診断情報をコピーできませんでした'); }
}
function closeMore() { $('toolbarMore').classList.remove('expanded'); $('moreButton').setAttribute('aria-expanded', 'false'); updateToolbarViewport(); }
function updateToolbarVisibility() {
  document.body.classList.toggle('compact-editor', isCompactEditor());
  const active = Boolean(state.user && state.view === 'editor' && state.mode !== 'preview');
  document.body.classList.toggle('editor-active', active);
  if (!active) document.body.classList.remove('editor-typing');
  updateToolbarViewport();
}
function updateTypingFocus(typing) {
  const compact = isCompactEditor(); document.body.classList.toggle('compact-editor', compact);
  document.body.classList.toggle('editor-typing', Boolean(typing && state.user && state.view === 'editor' && state.mode !== 'preview' && compact));
  updateToolbarViewport();
}
// タイプライター表示：入力中の行が見えている枠の下の方に来たら、上から約4割の高さまで本文を送る。
const TYPEWRITER_LINE = 0.4;
let typewriterFrame = 0, caretMeasure = null;
function updateTypewriterTail() {
  const tail = Math.round(bodyInput.clientHeight * (1 - TYPEWRITER_LINE) - 40);
  bodyInput.style.setProperty('--typewriter-tail', `${Math.max(0, tail)}px`);
}
function caretTop() {
  // textareaと同じ文字組みの見えない要素にカーソル前までの本文を入れ、カーソルの高さを測る。
  if (!caretMeasure) { caretMeasure = document.createElement('div'); caretMeasure.setAttribute('aria-hidden', 'true'); document.body.append(caretMeasure); }
  const style = getComputedStyle(bodyInput);
  caretMeasure.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;height:auto;overflow:hidden;box-sizing:border-box;border:0;';
  for (const name of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'whiteSpace', 'overflowWrap', 'wordBreak', 'tabSize', 'paddingTop', 'paddingLeft', 'paddingRight']) caretMeasure.style[name] = style[name];
  caretMeasure.style.width = `${bodyInput.clientWidth}px`;
  caretMeasure.textContent = bodyInput.value.slice(0, bodyInput.selectionEnd);
  const marker = document.createElement('span'); marker.textContent = '\u200b'; caretMeasure.append(marker);
  return marker.offsetTop;
}
function keepCaretInView() {
  typewriterFrame = 0;
  if (document.activeElement !== bodyInput || state.composing || bodyInput.selectionStart !== bodyInput.selectionEnd) return;
  updateTypewriterTail();
  // キーボードやツールバーで隠れている部分を除いた、実際に見えている範囲で位置を決める。
  const rect = bodyInput.getBoundingClientRect(), viewport = window.visualViewport;
  let viewTop = Math.max(rect.top, viewport ? viewport.offsetTop : 0);
  let viewBottom = Math.min(rect.bottom, viewport ? viewport.offsetTop + viewport.height : window.innerHeight);
  const bar = document.querySelector('.editor-pane > .toolbar-wrap');
  // 上に貼り付くツールバー（PC・iPad）と下に固定されたツールバー（スマホ）が重なる分を除く。
  if (bar && ['fixed', 'sticky'].includes(getComputedStyle(bar).position)) {
    const barRect = bar.getBoundingClientRect();
    if (barRect.bottom > viewTop && barRect.top < viewBottom) {
      if (barRect.top + barRect.bottom < viewTop + viewBottom) viewTop = Math.max(viewTop, barRect.bottom);
      else viewBottom = Math.min(viewBottom, barRect.top);
    }
  }
  if (viewBottom - viewTop < 60) return;
  const caretOnScreen = rect.top + caretTop() - bodyInput.scrollTop;
  const target = viewTop + (viewBottom - viewTop) * TYPEWRITER_LINE;
  if (caretOnScreen > target) bodyInput.scrollTop += Math.round(caretOnScreen - target);
}
function scheduleTypewriter() { if (!typewriterFrame && typeof requestAnimationFrame === 'function') typewriterFrame = requestAnimationFrame(keepCaretInView); }
function updateToolbarViewport() {
  const viewport = window.visualViewport, gap = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
  document.documentElement.style.setProperty('--keyboard-gap', `${gap}px`);
  document.documentElement.style.setProperty('--keyboard-safe-area', gap > 100 ? '0px' : 'env(safe-area-inset-bottom, 0px)');
  document.documentElement.style.setProperty('--mobile-bar-height', `${document.querySelector('.toolbar-wrap').offsetHeight || 78}px`);
  document.documentElement.style.setProperty('--editor-viewport-height', `${viewport?.height || window.innerHeight}px`);
  document.documentElement.style.setProperty('--editor-header-height', `${document.querySelector('.app-header').offsetHeight || 58}px`);
}
function onBodyKeydown(event) {
  if (event.isComposing || state.composing || event.keyCode === 229) return;
  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && event.key.toLowerCase() === 'z') { event.preventDefault(); toolbar(event.shiftKey ? 'redo' : 'undo'); return; }
  if (modifier && event.key.toLowerCase() === 'y') { event.preventDefault(); toolbar('redo'); return; }
  if (event.key === 'Enter') { event.preventDefault(); const edit = enterEdit(bodyInput.value, bodyInput.selectionStart, bodyInput.selectionEnd, event.shiftKey); applyEdit(edit.text, edit.start, edit.end); }
}
function init() {
  document.body.dataset.appVersion = VERSION; $('appVersion').textContent = `v${VERSION}`;
  try { state.mode = localStorage.getItem(VIEW_KEY) || 'edit'; } catch {}
  setEditorMode(state.mode, false); resetHistory(); updateToolbarVisibility(); updateTypewriterTail(); refreshSyncStatus(); void setupFirebase();
}
titleInput.addEventListener('input', scheduleSave);
bodyInput.addEventListener('input', () => { updatePreview(); if (!state.composing) recordHistory(); scheduleSave(); scheduleTypewriter(); });
window.addEventListener('resize', updateTypewriterTail);
for (const input of [titleInput, bodyInput]) {
  input.addEventListener('compositionstart', () => { state.composing = true; state.composingInput = input; });
  input.addEventListener('compositionend', finishComposition);
  input.addEventListener('blur', () => { if (state.composingInput === input) finishComposition(); if (input === bodyInput) updateTypingFocus(false); });
}
bodyInput.addEventListener('keydown', onBodyKeydown);
const hasImageFiles = (transfer) => Array.from(transfer?.files || []).some((file) => file.type?.startsWith('image/'));
bodyInput.addEventListener('paste', (event) => { if (hasImageFiles(event.clipboardData)) { event.preventDefault(); void addImages(event.clipboardData.files); } });
bodyInput.addEventListener('dragover', (event) => { if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault(); });
bodyInput.addEventListener('drop', (event) => { if (hasImageFiles(event.dataTransfer)) { event.preventDefault(); void addImages(event.dataTransfer.files); } });
$('imageFileInput').addEventListener('change', (event) => { const files = Array.from(event.target.files || []); event.target.value = ''; void addImages(files); });
$('preview').addEventListener('click', (event) => { const button = event.target.closest?.('[data-save-image]'); if (button) void saveImage(button.dataset.saveImage); });
bodyInput.addEventListener('focus', () => { updateTypingFocus(true); updateTypewriterTail(); });
$('finishInputButton').addEventListener('click', () => { finishComposition(); bodyInput.blur(); updateTypingFocus(false); });
$('listSortSelect').addEventListener('change', (event) => changeListSort(event.target.value));
const toolbarWrap = document.querySelector('.toolbar-wrap');
toolbarWrap.addEventListener('pointerdown', (event) => { if (event.target.closest('button') && document.activeElement === bodyInput) event.preventDefault(); });
toolbarWrap.addEventListener('click', (event) => { const action = event.target.closest('[data-action]')?.dataset.action; if (action) { toolbar(action); closeMore(); } });
$('moreButton').addEventListener('click', () => { const expanded = $('toolbarMore').classList.toggle('expanded'); $('moreButton').setAttribute('aria-expanded', String(expanded)); updateToolbarViewport(); });
document.addEventListener('click', (event) => {
  if (!event.target.closest('.toolbar-wrap')) closeMore();
  if (state.listTagEditor && !event.target.closest('.list-tag-field')) closeListTagEditor(false);
});
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMore(); });
$('markdownCopyButton').addEventListener('click', () => copyMarkdown().catch(() => toast('コピーできませんでした。.md保存も利用できます')));
$('downloadButton').addEventListener('click', download); $('backupButton').addEventListener('click', backup);
for (const id of ['newButton', 'listNewButton']) $(id).addEventListener('click', () => newDraft());
for (const id of ['homeButton', 'homeNavButton', 'listHomeButton']) $(id).addEventListener('click', openHome);
$('draftsButton').addEventListener('click', () => openJournalList());
$('homeAllButton').addEventListener('click', () => openJournalList('all'));
$('homeTrashButton').addEventListener('click', () => openJournalList('all', { trash: true }));
$('bookCards').addEventListener('click', (event) => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.openBook) openJournalList(button.dataset.openBook);
  if (button.dataset.newBook) newDraft(button.dataset.newBook);
});
$('settingsButton').addEventListener('click', () => showView('settings'));
$('bulkDiaryButton').addEventListener('click', requestBulkDiaryConversion);
$('bulkDiaryConfirmButton').addEventListener('click', convertUncategorizedToDiary);
$('bulkDiaryCancelButton').addEventListener('click', () => { $('bulkDiaryConfirmation').classList.add('hidden'); $('bulkDiaryButton').focus(); });
$('legacySettingsButton').addEventListener('click', () => showView('settings'));
for (const id of ['loginButton', 'gateLoginButton']) $(id).addEventListener('click', signInWithGoogle);
$('logoutButton').addEventListener('click', logout); $('migrateLocalButton').addEventListener('click', migrateLocal);
$('dismissLegacyButton').addEventListener('click', dismissLegacyNotice);
$('reviewLegacyButton').addEventListener('click', () => { state.legacyImported = false; state.legacyReviewShown = false; persistLocal([]); updateMigrationPanel(); });
$('retrySyncButton').addEventListener('click', retrySync); $('copyDiagnosticButton').addEventListener('click', copyDiagnostic);
$('trashButton').addEventListener('click', () => { if (state.bulkPurging || state.bulkAssigning) return; state.showTrash = !state.showTrash; state.listTagEditor = null; state.selectedTrash.clear(); cancelPurge(false); $('purgeResult').textContent = ''; renderList(); });
$('draftList').addEventListener('click', (event) => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.openListTag) return openListTagEditor(button.dataset.openListTag, button.dataset.tagKind);
  if (button.dataset.closeListTag) return closeListTagEditor();
  if (button.dataset.pin) return togglePin(button.dataset.pin);
  if (button.dataset.edit) { setEditorMode('edit'); loadDraft(button.dataset.edit); } if (button.dataset.restore) restoreDraft(button.dataset.restore);
  if (button.dataset.delete && confirm('このJournalをごみ箱へ移しますか？あとで復元できます。')) deleteDraft(button.dataset.delete);
});
for (const [id, mode] of [['editTab', 'edit'], ['previewTab', 'preview'], ['splitTab', 'split']]) $(id).addEventListener('click', () => setEditorMode(mode));
$('templateButton').addEventListener('click', openTemplatePanel);
$('templateSettingsPanel').addEventListener('click', (event) => { const button = event.target.closest('button'); if (button && state.templateEdit) handleTemplateEdit(button); });
$('openTemplateSettingsButton').addEventListener('click', () => openTemplateEditor('settings'));
$('templatePanel').addEventListener('click', (event) => {
  const button = event.target.closest('button'); if (!button) return;
  if (state.templateEdit) return handleTemplateEdit(button);
  if (button.hasAttribute('data-template-edit')) return openTemplateEditor();
  if (button.dataset.templateId) chooseTemplate(button.dataset.templateId);
  else if (button.dataset.templateAppend) insertTemplate(button.dataset.templateAppend);
  else if (button.hasAttribute('data-template-cancel')) { state.pendingTemplateId = null; renderTemplatePanel(); }
  else if (button.hasAttribute('data-template-close')) closeTemplatePanel(true);
  else if (button.hasAttribute('data-template-blank')) { closeTemplatePanel(); titleInput.focus(); }
});
categorySelect.addEventListener('change', () => { updateNoteStatusControls(); scheduleSave(); });
noteStatusSelect.addEventListener('change', scheduleSave);
$('editCreatedAtButton').addEventListener('click', openCreatedAtEditor);
$('createdAtForm').addEventListener('submit', saveCreatedAt);
$('cancelCreatedAtButton').addEventListener('click', () => { closeCreatedAtEditor(); $('editCreatedAtButton').focus(); });
$('createdAtForm').addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); closeCreatedAtEditor(); $('editCreatedAtButton').focus(); } });
$('searchInput').addEventListener('input', (event) => { if (state.bulkPurging) return; state.searchQuery = event.target.value; state.listTagEditor = null; state.selectedTrash.clear(); cancelPurge(false); $('purgeResult').textContent = ''; renderList(); });
$('draftList').addEventListener('change', (event) => {
  const select = event.target.closest('[data-list-tag-select]');
  if (select) return changeListTag(select.dataset.listTagSelect, select.dataset.tagKind, select.value);
  const input = event.target.closest('[data-trash-select]'); if (!input || state.bulkPurging || !state.showTrash) return;
  if (input.checked) state.selectedTrash.add(input.dataset.trashSelect); else state.selectedTrash.delete(input.dataset.trashSelect);
  cancelPurge(false); $('purgeResult').textContent = ''; updateTrashControls();
});
$('draftList').addEventListener('keydown', (event) => { if (event.key === 'Escape' && state.listTagEditor) { event.preventDefault(); closeListTagEditor(); } });
$('trashSelectAll').addEventListener('change', (event) => {
  if (state.bulkPurging || !state.showTrash) return;
  for (const id of state.visibleTrashIds) event.target.checked ? state.selectedTrash.add(id) : state.selectedTrash.delete(id);
  cancelPurge(false); $('purgeResult').textContent = ''; renderList();
});
$('purgeSelectedButton').addEventListener('click', requestPurge);
$('purgeCancelButton').addEventListener('click', () => cancelPurge());
$('purgeConfirmButton').addEventListener('click', purgeSelectedDrafts);
$('listFilters').addEventListener('click', (event) => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.subFilter) setListSubFilter(button.dataset.subFilter);
  if (button.dataset.noteFilter) setListNoteFilter(button.dataset.noteFilter);
});
$('categoryAddForm').addEventListener('submit', (event) => { event.preventDefault(); if (addCategory($('categoryNameInput').value, $('categoryBookSelect').value)) $('categoryNameInput').value = ''; });
$('categoryManageList').addEventListener('click', (event) => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.moveUp) moveCategory(button.dataset.moveUp, -1); if (button.dataset.moveDown) moveCategory(button.dataset.moveDown, 1);
  if (button.dataset.moveBook) moveCategoryBook(button.dataset.moveBook);
  if (button.dataset.deleteCategory && confirm('カテゴリを削除しますか？このカテゴリの記事は日記・noteの「分類なし」に戻ります。')) deleteCategory(button.dataset.deleteCategory);
});
window.addEventListener('online', retrySync); window.addEventListener('offline', invalidateSyncConfirmation);
window.addEventListener('pageshow', (event) => { if (event.persisted) retrySync(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') retrySync(); else invalidateSyncConfirmation();
});
window.addEventListener('pagehide', () => { if (state.user) persistLocal(); });
window.addEventListener('pointerdown', (event) => {
  if (!['mouse', 'touch', 'pen'].includes(event.pointerType)) return;
  state.pointerType = event.pointerType;
  if (isCompactEditor() && state.mode === 'split') setEditorMode('edit');
  updateTypingFocus(document.activeElement === bodyInput);
}, { passive: true });
window.addEventListener('resize', () => { if (isCompactEditor() && state.mode === 'split') setEditorMode('edit'); updateTypingFocus(document.activeElement === bodyInput); });
window.visualViewport?.addEventListener('resize', updateToolbarViewport); window.visualViewport?.addEventListener('scroll', updateToolbarViewport);
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateToolbarViewport).observe(toolbarWrap);
init();
