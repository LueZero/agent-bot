// Import the upstream workspace browser graph into the existing platform.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const postcss = require('postcss');
const root = path.resolve(process.argv[2] || '');
const commit = 'ef517d7c86c6f2fbc66a901d6ff2f2215f905116';
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() !== commit) throw Error('Expected pi-web v0.20.0 pinned source');
const dest = path.resolve('src/vendor/pi-web/chat');
const bridge = path.resolve('src/components/bot/pi-chat');
const orchestration = path.resolve(__dirname, '../../orchestration');
const sdkName = '@earendil-works/pi-ai';
const sdkVersion = JSON.parse(fs.readFileSync(path.join(orchestration, 'package.json'), 'utf8')).dependencies[sdkName];
const sdkDirectory = path.join(orchestration, 'node_modules', sdkName);
if (JSON.parse(fs.readFileSync(path.join(sdkDirectory, 'package.json'), 'utf8')).version !== sdkVersion) throw Error(`Expected Pi SDK JSON helper ${sdkVersion}`);
const parser = fs.readFileSync(path.join(sdkDirectory, 'dist', 'utils', 'json-parse.js'), 'utf8');
fs.mkdirSync(bridge, { recursive: true });
fs.writeFileSync(path.join(bridge, 'json-parse.js'), '// MIT, Copyright (c) 2026 Earendil Inc. See THIRD_PARTY_NOTICES.md.\n' + parser.replace(/^\/\/# sourceMappingURL=.*$/m, ''));
const seen = new Set(), files = [];
const previousManifest = path.join(dest, 'UPSTREAM.json');
const previousFiles = fs.existsSync(previousManifest) ? JSON.parse(fs.readFileSync(previousManifest, 'utf8')).files : [];
const relative = (from, to) => { const value = path.relative(path.dirname(from), to).replaceAll('\\', '/'); return value.startsWith('.') ? value : './' + value; };
function resolve(from, name) {
  const base = name.startsWith('@/') ? path.join(root, name.slice(2)) : path.resolve(path.dirname(from), name);
  return ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts'].map(ext => base + ext).find(p => fs.existsSync(p) && fs.statSync(p).isFile());
}
function importOne(file) {
  if (seen.has(file)) return; seen.add(file);
  const rel = path.relative(root, file).replaceAll('\\', '/');
  const out = path.join(dest, rel.replace(/\.tsx$/, '.jsx').replace(/\.ts$/, '.js'));
  const original = fs.readFileSync(file, 'utf8');
  files.push({ path: rel, sha256: crypto.createHash('sha256').update(original).digest('hex') });
  if(file.endsWith('.css')){ fs.mkdirSync(path.dirname(out),{recursive:true}); fs.writeFileSync(out,original); return; }
  let text = original.replace(/\r\n/g,'\n').replace(/(["'])@\/([^"']+)\1/g, (_, quote, spec) => quote + relative(file, path.join(root, spec)) + quote);
  text = text.replaceAll('Pi Web', 'Agent Bot').replaceAll('/icons/apple-touch-icon.png', '/agent-bot.svg');
  text = text.replace('import { createPortal } from "react-dom";', `import { createPortal } from "${relative(out, path.join(bridge, 'Portal'))}";`);
  if (rel === 'components/AppShell.tsx') {
    const actionsStart = text.indexOf('const renderChatToolbarActions =');
    const actionsEnd = text.indexOf('const renderSessionStatsButton =', actionsStart);
    let actions = text.slice(actionsStart, actionsEnd);
    const opening = actions.indexOf('<div style={{'), openingEnd = actions.indexOf('>', opening);
    const closing = actions.lastIndexOf('</div>');
    if (actionsStart < 0 || actionsEnd < 0 || opening < 0 || closing < openingEnd) throw Error('Review upstream chat toolbar');
    actions = actions.slice(0, opening) + '<><div className="ab-native-chat-actions" style={{ display: "flex", alignItems: "stretch", height: "100%", flex: mobile ? "0 0 auto" : "0 1 auto", minWidth: 0, overflowX: mobile ? "visible" : "auto", scrollbarWidth: "none" }}>' + actions.slice(openingEnd + 1, closing) + '</div><WorkspaceControls mobile={mobile} /></>' + actions.slice(closing + 6);
    text = text.slice(0, actionsStart) + actions + text.slice(actionsEnd);
    const statsStart = text.indexOf('const renderSessionStatsButton =');
    const statsEnd = text.indexOf('const renderDebugButton =', statsStart);
    let stats = text.slice(statsStart, statsEnd);
    stats = stats.replace(/marginLeft:\s*0,/, 'marginLeft: mobile ? 0 : "auto",').replace(/flex:\s*mobile\s*\?\s*1\s*:\s*undefined/, 'flex: mobile ? 1 : "0 0 auto"');
    const desktop = stats.lastIndexOf('<>');
    if (statsStart < 0 || statsEnd < 0 || desktop < 0) throw Error('Review upstream session statistics');
    stats = stats.slice(0, desktop + 2) + '{!((tokens && (tokens.input > 0 || tokens.output > 0 || tokens.cacheRead > 0)) || costText || desktopContextText) && showChat && <span>{translate("session.title")}</span>}' + stats.slice(desktop + 2);
    stats = stats.replace('<button', '<button data-session-statistics={mobile ? "mobile" : "desktop"}');
    text = text.slice(0, statsStart) + stats + text.slice(statsEnd);
    text = `import { WorkspaceControls } from "${relative(out, path.join(bridge, 'WorkspaceControls'))}";\n` + text;
    const sidebarStart = text.indexOf('const sidebarContent =');
    const sidebarEnd = text.indexOf('</>', sidebarStart);
    if (sidebarStart < 0 || sidebarEnd < 0) throw Error('Review upstream sidebar chrome');
    const sidebar = text.slice(sidebarStart, sidebarEnd).replace('<SessionSidebar', '<WorkspaceBrand /><SessionSidebar');
    text = text.slice(0, sidebarStart) + sidebar + '<WorkspaceAccount onOpenSettings={() => { setSettingsOpenAtHome(false); setSettingsSection("account" as any); }} />' + text.slice(sidebarEnd);
    text = `import { WorkspaceBrand, WorkspaceAccount } from "${relative(out, path.join(bridge, 'WorkspaceChrome'))}";\n` + text;
    text = text.replace('height: "var(--app-viewport-height, 100dvh)"', 'height: "100%"');
    text = `import { WorkspaceIntegration } from "${relative(out, path.join(bridge, 'WorkspaceIntegration'))}";\n` + text;
    text = text.replace('<OpenSessionContext.Provider value={openSessionInPage}>', '<OpenSessionContext.Provider value={openSessionInPage}><WorkspaceIntegration session={selectedSession} onSelectSession={openSessionInPage} onMention={handleAtMention} onOpenFile={handleOpenFile}/>');
    text = text.replace('window.open(\n      `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`,\n      "_blank",\n      "noopener,noreferrer",\n    );', 'void downloadNative(`/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`, undefined, true);');
    text = `import { downloadNative } from "${relative(out, path.join(bridge, 'transport'))}";\n` + text;
  }
  if (rel === 'components/ChatInput.tsx') {
    text = `import { workspaceContext } from "${relative(out, path.join(bridge, 'context'))}";\n` + text;
    const voiceMarker = '{/* Model selector - visible always, busy while a switch is pending; a switch during a run applies from its next request */}';
    const voicePosition = text.indexOf(voiceMarker);
    if (voicePosition < 0 || text.indexOf(voiceMarker, voicePosition + voiceMarker.length) >= 0) throw Error('Review upstream attachment controls');
    text = text.slice(0, voicePosition) + '<WorkspaceVoiceButton size={controlSize}/>\n            ' + text.slice(voicePosition);
    text = `import { WorkspaceVoiceButton } from "${relative(out, path.join(bridge, 'WorkspaceControls'))}";\n` + text;
    text = text.replaceAll('const msg = value.trim();', 'const msg = value.trim(); if (/^\\/(fork|clone|edit|side)(?:\\s|$)/i.test(msg)) { workspaceContext().notify("目前停用分支、編輯重送、複製對話及側邊對話。"); return; }');
    // The platform owns execution and permissions. Expose only the existing compact command.
    text = text.replace(/const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand\[\] = \[[\s\S]*?\n\];/, 'const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand[] = [{ name: "compact", description: "chat.commandCompact", source: "builtin" }];');
  }
  if (rel === 'components/MarkdownBody.tsx') {
    text = `import { PlatformMarkdownCode, PlatformMarkdownImage } from "${relative(out, path.join(bridge, 'markdown'))}";\n` + text;
    text = text.replace('function MarkdownImage(', 'function OriginalMarkdownImage(');
    text = text.replace(/<MarkdownImage\b/g, '<PlatformMarkdownImage');
    const marker = 'code({';
    const at = text.indexOf(marker);
    if (at < 0) throw Error('Review Markdown code renderer');
    // Keep upstream normal code rendering; intercept only the platform file-card format.
    text = text.slice(0, at) + text.slice(at).replace(/code\(\{([^}]*)\}([^)]*)\)\s*\{/, (match, params, tail) => `${match}\n        if (/language-(file-card|interactive-card)/.test(className ?? "")) return <PlatformMarkdownCode className={className}>{children}</PlatformMarkdownCode>;`);
  }
  if(rel==='lib/markdown.ts'){text=`import { remarkInteractive } from "${relative(out,path.join(bridge,'markdown'))}";\n`+text;text=text.replace('export const markdownRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [','export const markdownRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [remarkInteractive,');}
  if(rel==='components/ChatWindow.tsx'){
    text=`import { NativeArtifacts } from "${relative(out,path.join(bridge,'NativeArtifact'))}";\n`+text;
    text=`import { ToolResultCards, ToolResultReviewContext } from "${relative(out,path.join(bridge,'ToolResultCards'))}";\n`+text;
    const tail='for (let renderIdx = finalAssistantIdx + 1; renderIdx < endIdx; renderIdx++) {';
    if(!text.includes(tail))throw Error('Review tool result cards in completed turns');
    text=text.replace(tail,'if(finalAnswerMessage) rendered.push(<NativeArtifacts key={`artifacts-${messageKeys[groupStartIdx]}`} content={messages.slice(groupStartIdx, finalAssistantIdx+1).flatMap(m=>m.role==="toolResult"?m.content:[])}/>);\n                    const presentationBlocks = messages.slice(groupStartIdx, finalAssistantIdx + 1).flatMap(m => m.role === "toolResult" ? (m.content ?? []).filter(block => block.type === "toolPresentation") : []);\n                    if (presentationBlocks.length) rendered.push(<ToolResultCards key={`cards-${messageKeys[groupStartIdx]}`} content={presentationBlocks}/>);\n                    '+tail);
    const transcript=/<div\s+ref=\{attachTranscriptRows\}\s+className="transcript-rows">\s*\{rendered\.slice\(startIndex\)\}\s*<\/div>/;
    if(!transcript.test(text))throw Error('Review tool result verification in transcript');
    text=text.replace(transcript, rows=>'<ToolResultReviewContext.Provider value={session?.platformReadOnly ? null : { disabled: sessionBusy || isStreaming || isCompacting, send: handleSend }}>'+rows+'</ToolResultReviewContext.Provider>');
  }
  if (rel === 'components/FileViewer.tsx') {
    text = `import { InteractiveFrame, isInteractivePath } from "${relative(out, path.join(bridge, 'InteractiveFrame'))}";\n` + text.replace('export function FileViewer(', 'function OriginalFileViewer(');
    text += '\nexport function FileViewer(props: any) { return isInteractivePath(props.filePath) ? <InteractiveFrame filePath={props.filePath}/> : <OriginalFileViewer {...props}/> }\n';
  }
  if (rel === 'lib/file-upload-client.ts') {
    const ast=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS),fn=ast.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='uploadFiles');
    if(!fn)throw Error('Review upstream upload function');
    text = `import { uploadNativeFiles } from "${relative(out, path.join(bridge, 'transport'))}";\n`+text.slice(0,fn.getStart(ast))+'export const uploadFiles = uploadNativeFiles;'+text.slice(fn.end);
  }
  if(rel==='components/FileExplorer.tsx'){
    text=`import { downloadNative } from "${relative(out,path.join(bridge,'transport'))}";\n`+text;
    text=text.replace('const link = document.createElement("a");\n          link.href = `/api/files/${encodeFilePathForApi(node.fullPath)}?type=download`;\n          link.download = node.name;\n          link.click();','void downloadNative(`/api/files/${encodeFilePathForApi(node.fullPath)}?type=download`,node.name);');
  }
  if (rel === 'lib/session-links.ts') text = text.replace('return `?session=${encodeURIComponent(sessionId)}`;', 'const query = new URLSearchParams(location.search); query.set("session", sessionId); return location.pathname + "?" + query;').replace('return `?cwd=${encodeURIComponent(cwd)}`;', 'const query = new URLSearchParams(location.search); query.delete("session"); query.set("cwd", cwd); return location.pathname + "?" + query;');
  if (rel === 'lib/session-reference.ts') text = text.replace('[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '[A-Za-z0-9_~.-]{1,256}');
  if (rel === 'lib/session-reference-target.ts') text = text.replace('MAX_SESSION_REFERENCES = 8', 'MAX_SESSION_REFERENCES = 3');
  if (rel === 'lib/session-ui-state-shared.ts') text = text.replace(/^export const SESSION_ID_PATTERN = .*$/m, 'export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;');
  if (rel === 'lib/draft-store.ts') text += `
export function pruneWorkspaceDrafts(ids: Set<string>) {
  const storage = getBrowserStorage();
  const known = new Set([...drafts.keys(), ...(storage ? storedDraftKeys(storage).map(key => key.slice(STORAGE_PREFIX.length)) : [])]);
  for (const id of known) if (/^[A-Za-z0-9_-]+\\.[A-Za-z0-9_.~-]+$/.test(id) && !ids.has(id)) clearDraft(id);
}
`;
  if (rel === 'lib/session-view-cache.ts') text += `
export function pruneWorkspaceSessionViews(ids: Set<string>) {
  for (const id of cache().keys()) if (!ids.has(id)) cache().delete(id);
}
`;
  if (rel === 'lib/sidebar-actions.ts') text = text.replace('outcome.running.push(...(data.running ?? []));', 'outcome.running.push(...(data.running ?? [])); if (data.pending?.length || data.error) { outcome.error = data.error ?? "Cleanup pending"; break; }');
  if (rel === 'components/SessionSidebar.tsx') {
    text = text.replace(/^[ \t]*\{stacked\s*&&\s*<PiWebTitle[^>]*\/>\}[ \t]*\r?\n/m, '');
    text = text.replace('sessionMenuEntries(', 'platformSessionMenuEntries(');
    text = text.replace('platformSessionMenuEntries(row.context, row.status)', 'platformSessionMenuEntries(row.context, row.status, row.family.root.platformReadOnly)');
    text = `import { platformSessionMenuEntries } from "${relative(out, path.join(bridge, 'capabilities'))}";\n` + text;
    const deletionStart=text.indexOf('const performDelete = useCallback('),deletionEnd=text.indexOf('// Only Shift skips the confirmation',deletionStart);
    if(deletionStart<0||deletionEnd<0)throw Error('Review upstream session deletion');
    const deletion=text.slice(deletionStart,deletionEnd)
      .replace('// Drafts are kept in this browser\'s storage: they go with their sessions.', 'if (!res.ok) { const data = await res.json().catch(() => ({})); throw new Error(data.error ?? `刪除失敗（HTTP ${res.status}）`); }\n      // Drafts go only after deletion was accepted.')
      .replace('catch {\n      // The row stays; the next refresh shows what happened.\n    }', 'catch (error) {\n      showToast(error instanceof Error ? error.message : "無法刪除對話，請稍後重試。");\n    }')
      .replace('[loadSessions, onSessionDeleted]', '[loadSessions, onSessionDeleted, showToast]');
    text=text.slice(0,deletionStart)+deletion+text.slice(deletionEnd);
  }
  text = text.replaceAll('process.env.NEXT_PUBLIC_APP_VERSION', '"0.20.0"').replaceAll('process.env.NEXT_PUBLIC_PI_VERSION', JSON.stringify(sdkVersion));
  if (rel === 'hooks/useTheme.ts') text = `export { useTheme, isDarkTheme } from "${relative(out, path.join(bridge, 'capabilities'))}";`;
  if (rel === 'hooks/useViewportHeight.ts') text = text.replace('const root = document.documentElement;', 'const root = document.querySelector(".pi-chat") ?? document.documentElement;');
  text = text.replace(/(["'])(next\/navigation|next\/image)\1/g, (_, q, name) => q + relative(out, path.join(bridge, name === 'next/navigation' ? 'navigation' : 'Media')) + q);
  for (const component of ['SettingsPanel', 'TerminalPanel', 'DebugPanel']) text = text.replace(new RegExp('(["\x27])\\./' + component + '\\1', 'g'), JSON.stringify(relative(out, path.join(bridge, 'capabilities'))));
  if (rel === 'hooks/useI18n.tsx') text = text.replaceAll('document.documentElement.lang = next;', '');
  if(['lib/draft-store.ts','lib/session-view-cache.ts','lib/idle-message-read.ts'].includes(rel)){
    text=`import { scopedMap, scopedSet } from "${relative(out,path.join(bridge,'storage'))}";\n`+text;
    text=text.replace(/new Map\b/g,'scopedMap').replace(/new Set\b/g,'scopedSet');
  }
  if (rel === 'hooks/useFontPreferences.ts' || rel === 'hooks/useChatAppearance.ts') text = text.replaceAll('document.documentElement.style', 'document.querySelector(".pi-chat")?.style');
  if (rel === 'components/MessageView.tsx') {
    text = text.replace('from "@earendil-works/pi-ai/utils/json-parse"', `from "${relative(out, path.join(bridge, 'json-parse.js'))}"`);
    const toolResult = /if \(message\.role === "toolResult"\) \{\s*(?:\/\/[^\n]*\s*)?return null;\s*\}/;
    if(!toolResult.test(text))throw Error('Review tool result cards in streaming turns');
    text = `import { ToolResultCards } from "${relative(out, path.join(bridge, 'ToolResultCards'))}";\n` + text.replace(toolResult, 'if (message.role === "toolResult") return <ToolResultCards content={message.content ?? []}/>;');
  }
  if (file.endsWith('.tsx')) text = gateJsx(text, file, out);
  let compiled = ts.transpileModule(text, { fileName: file, compilerOptions: { jsx: ts.JsxEmit.Preserve, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  if (rel === 'components/AppShell.tsx') compiled = stabilizeAgentToolbar(compiled);
  if (rel === 'hooks/useAgentSession.ts') {
    const marker = '    const loadContext = useCallback(async (sid, leafId, before, options) => {';
    if (!compiled.includes(marker)) throw Error('Review voice session refresh integration');
    compiled = compiled.replace(marker, `    useEffect(() => {
        const onVoiceSessionUpdated = (event) => {
            const sid = event.detail?.id;
            if (sid && sessionIdRef.current === sid && !agentRunningRef.current)
                void loadSession(sid, false, false, { force: true });
        };
        window.addEventListener("pi-voice:session-updated", onVoiceSessionUpdated);
        return () => window.removeEventListener("pi-voice:session-updated", onVoiceSessionUpdated);
    }, [loadSession]);
` + marker);
  }
  if (rel === 'hooks/useChatAppearance.ts' || rel === 'hooks/useStoredChoice.ts') {
    compiled = `import { getChatStorageScope } from "${relative(out, path.join(bridge, 'storage'))}";\n` + compiled;
    if (rel === 'hooks/useChatAppearance.ts') {
      compiled = compiled.replace('let appearance = null;', 'let appearance = null; let snapshotScope = getChatStorageScope();');
      compiled = compiled.replace('function getSnapshot() {', 'function getSnapshot() {\n if (snapshotScope !== getChatStorageScope()) { snapshotScope = getChatStorageScope(); appearance = null; }');
    } else {
      compiled = compiled.replace('let value = null;', 'let value = null; let snapshotScope = getChatStorageScope();');
      compiled = compiled.replace('function getSnapshot() {', 'function getSnapshot() {\n if (snapshotScope !== getChatStorageScope()) { snapshotScope = getChatStorageScope(); value = null; unsaved = false; }');
    }
  }
  compiled = compiled.replaceAll('"/api/', '"/pi-native-api/').replaceAll('`/api/', '`/pi-native-api/').replaceAll("'/api/", "'/pi-native-api/");
  const ast = ts.createSourceFile(file, compiled, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.JSX : ts.ScriptKind.JS);
  const imports = [];
  function scan(node) {
    const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : null;
    if (spec && ts.isStringLiteral(spec) && spec.text.startsWith('.')) { const next = resolve(file, spec.text); if (next && next.startsWith(root + path.sep)) imports.push(next); }
    ts.forEachChild(node, scan);
  }
  scan(ast);
  if (/\bfetch\(/.test(compiled)) compiled = `import { platformFetch as fetch } from "${relative(out, path.join(bridge, 'transport'))}";\n` + compiled;
  if (/\bEventSource\b/.test(compiled)) { compiled = compiled.replace(/\bEventSource\b/g, 'PlatformEventSource'); compiled = `import { PlatformEventSource } from "${relative(out, path.join(bridge, 'transport'))}";\n` + compiled; }
  if (/\blocalStorage\b|\bsessionStorage\b/.test(compiled)) {
    compiled = compiled.replace(/\bwindow\.localStorage\b/g, 'localStorage').replace(/\bwindow\.sessionStorage\b/g, 'sessionStorage');
    compiled = `import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "${relative(out, path.join(bridge, 'storage'))}";\n` + compiled;
  }
  compiled = require('./pi-chat-controls.cjs')(rel, compiled);
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, compiled);
  imports.forEach(importOne);
}
function stabilizeAgentToolbar(source) {
  const start = source.indexOf('    const renderAgentsBadge =');
  const end = source.indexOf('    const renderAgentsButton =', start);
  if (start < 0 || end <= start) throw Error('Review upstream Agent badge');
  const badge = source.slice(start, end);
  const spinner = badge.indexOf('<circle');
  const closeSvg = badge.indexOf('</svg>', spinner);
  if (spinner < 0 || closeSvg < 0) throw Error('Review upstream Agent spinner');
  source = source.slice(0, start) + `    const renderAgentsBadge = (badge) => (<span aria-hidden="true" className="ab-agent-count" style={{
            visibility: badge?.count ? "visible" : "hidden",
            background: badge?.running ? "color-mix(in srgb, var(--accent) 22%, var(--bg-panel))" : "var(--bg-selected)",
            fontWeight: badge?.running ? 600 : undefined,
        }}>
      {badge?.running && (<svg className="animate-spin motion-reduce:animate-none" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          ${badge.slice(spinner, closeSvg)}</svg>)}
      {badge && (badge.count > 99 ? "99+" : badge.count)}
    </span>);
    // Keep the switcher outside the scrollable actions so a narrow bar cannot hide the badge.
` + source.slice(end);
  for (const [before, after] of [
    ['ref={agentsButtonRef} type="button" ', 'ref={agentsButtonRef} type="button" className="ab-agent-switcher"'],
    ['{agentsBadge && agentsBadge.count > 0 && renderAgentsBadge(agentsBadge, mobile)}', '{renderAgentsBadge(agentsBadge)}'],
    ['        {!(mobile && isNarrowMobile) && renderAgentsButton(mobile)}\n', ''],
    ['if (!mobile && (!showChat || (!sessionStats && !contextUsage)))', 'if (!mobile && !showChat)'],
    ['{isNarrowMobile && renderAgentsButton(true)}', '{renderAgentsButton(true)}'],
    ['{renderChatToolbarActions(false)}', '{showChat && renderAgentsButton(false)}\n              {renderChatToolbarActions(false)}'],
  ]) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) throw Error('Review upstream Agent toolbar: ' + before);
    source = source.replace(before, after);
  }
  return source;
}
function gateJsx(text, file, out) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), media = new Set();
  const gated = { ChatInput: ['onSideChat','onModelChange','onSetDefaultModel','onThinkingLevelChange','onSetDefaultThinkingLevel','onToolPresetChange','onRecallQueue'], MessageView: ['onFork','onEditContent'] };
  const result = ts.transform(source, [context => {
    const f = context.factory;
    function visit(node) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'OriginalMarkdownImage') return undefined;
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node, tag = opening.tagName.getText(source);
        if (ts.isJsxElement(node) && tag === 'span' && file.endsWith('ChatWindow.tsx') && opening.attributes.properties.some(a => ts.isJsxAttribute(a) && a.name.getText(source) === 'className' && a.initializer && ts.isStringLiteral(a.initializer) && a.initializer.text === 'new-session-meta')) return f.updateJsxElement(node, node.openingElement, [f.createJsxText('代理人協作工作空間')], node.closingElement);
        if (tag === 'button' && file.endsWith('AppShell.tsx') && /setBranchNavigatorOpen|terminal\.(new|open|create)|debug\.title|chat\.autoName/.test(opening.attributes.getText(source))) return f.createJsxSelfClosingElement(f.createIdentifier('DisabledControl'), undefined, f.createJsxAttributes([]));
      }
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const tag = node.tagName.getText(source), attributes = node.attributes.properties.map(a => ts.isJsxAttribute(a) && gated[tag]?.includes(a.name.getText(source)) ? f.updateJsxAttribute(a, a.name, f.createJsxExpression(undefined, f.createIdentifier('undefined'))) : a);
        if (['img','audio','video','iframe','a'].includes(tag)) media.add(tag);
        const name = media.has(tag) ? f.createIdentifier('Native' + tag[0].toUpperCase() + tag.slice(1)) : node.tagName;
        const updated = ts.isJsxSelfClosingElement(node) ? f.updateJsxSelfClosingElement(node, name, node.typeArguments, f.createJsxAttributes(attributes)) : f.updateJsxOpeningElement(node, name, node.typeArguments, f.createJsxAttributes(attributes));
        if (tag === 'ChatInput' && file.endsWith('ChatWindow.tsx')) return f.createParenthesizedExpression(f.createConditionalExpression(f.createPropertyAccessChain(f.createIdentifier('session'), f.createToken(ts.SyntaxKind.QuestionDotToken), 'platformReadOnly'), undefined, f.createNull(), undefined, updated));
        return ts.visitEachChild(updated, visit, context);
      }
      if (ts.isJsxClosingElement(node) && ['img','audio','video','iframe','a'].includes(node.tagName.getText(source))) { const tag = node.tagName.getText(source); media.add(tag); return f.updateJsxClosingElement(node, f.createIdentifier('Native' + tag[0].toUpperCase() + tag.slice(1))); }
      return ts.visitEachChild(node, visit, context);
    }
    return node => ts.visitNode(node, visit);
  }]);
  let output = ts.createPrinter().printFile(result.transformed[0]); result.dispose();
  if (media.size) output = `import { ${[...media].map(tag => 'Native' + tag[0].toUpperCase() + tag.slice(1)).join(',')} } from "${relative(out, path.join(bridge, 'Media'))}";\n` + output;
  if (file.endsWith('AppShell.tsx')) output = `import { DisabledControl } from "${relative(out, path.join(bridge, 'capabilities'))}";\n` + output;
  return output;
}
for (const entry of ['components/AppShell.tsx', 'hooks/useI18n.tsx', 'lib/session-ui-state-shared.ts']) importOne(path.join(root, entry));
// Preserve the platform sidebar's snapshot reuse and Retry-After handling on reimport.
const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const webPrefix = path.relative(gitRoot, process.cwd()).replaceAll('\\', '/');
execFileSync('git', ['apply', '--whitespace=nowarn', ...(webPrefix ? [`--directory=${webPrefix}`] : []), path.join(__dirname, 'pi-chat-sidebar.patch')], { cwd: gitRoot, stdio: 'inherit' });
// Scope original CSS to this route's component subtree. Keep platform navigation styles intact.
const css = postcss.parse(['globals.css','sidebar.css','sidebar-menu.css','settings.css'].map(file => fs.readFileSync(path.join(root, 'app', file), 'utf8')).join('\n'));
css.walkAtRules(rule => { if (['import', 'source', 'theme'].includes(rule.name)) rule.remove(); });
// Tailwind 3 processes this file separately from the platform's entry stylesheet.
css.walkAtRules('layer', rule => { if (rule.nodes) rule.replaceWith(...rule.nodes); });
css.walkRules(rule => {
  if (rule.parent.type === 'atrule' && /keyframes$/.test(rule.parent.name)) return;
  const selectors = rule.selectors.flatMap(selector => {
    const s = selector.trim();
    if (/^(html|body)(?:\s*,|$)|::view-transition/.test(s)) return [];
    if (s === ':root') return ['.pi-chat'];
    if (s.startsWith('html.dark')) return s.replace(/^html\.dark/, '.dark .pi-chat');
    if (s.startsWith('html[data-keyboard-open]')) return s.replace(/^html\[data-keyboard-open\]/,'.pi-chat[data-keyboard-open]');
    if (s.startsWith('html[')) return [];
    if (s.startsWith('[data-theme=')) return []; // Theme follows the platform's light/dark choice.
    return ['.pi-chat ' + s];
  });
  if (!selectors.length) rule.remove();
  else rule.selectors = selectors;
});
fs.writeFileSync(path.join(dest, 'chat.css'), css.toString());
function assets(dir) { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, entry.name); if (entry.isDirectory()) assets(p); else if (/\.(svg|png|woff2?|wav|mp3|ogg)$|license|ofl/i.test(entry.name)) { const target = path.resolve('public/pi-chat', path.relative(path.join(root, 'public'), p)); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(p, target); } } }
assets(path.join(root, 'public'));
for (const file of seen) {
  const out = path.join(dest, path.relative(root, file).replace(/\.tsx$/, '.jsx').replace(/\.ts$/, '.js'));
  fs.writeFileSync(out, fs.readFileSync(out, 'utf8').replaceAll('"/icons/', '"/pi-chat/icons/').replaceAll('`/icons/', '`/pi-chat/icons/').replaceAll('"/fonts/', '"/pi-chat/fonts/').replaceAll('"/sounds/','"/pi-chat/sounds/').replaceAll('"/provider-icons.svg','"/pi-chat/provider-icons.svg'));
}
const generated = new Set([...seen].map(file => path.resolve(dest, path.relative(root, file).replace(/\.tsx$/, '.jsx').replace(/\.ts$/, '.js'))));
for (const record of previousFiles) {
  if (typeof record.path !== 'string' || !/\.(tsx?|jsx?|css)$/.test(record.path)) continue;
  const obsolete = path.resolve(dest, record.path.replace(/\.tsx$/, '.jsx').replace(/\.ts$/, '.js'));
  if (!obsolete.startsWith(dest + path.sep)) throw Error('Invalid generated module path');
  if (!generated.has(obsolete)) fs.rmSync(obsolete, { force: true });
}
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(dest, 'LICENSE'));
fs.writeFileSync(path.join(dest, 'UPSTREAM.json'), JSON.stringify({ repository: 'https://github.com/agegr/pi-web', version: '0.20.0', commit, files }, null, 2) + '\n');
console.log('Imported original chat component browser graph:', files.length);
