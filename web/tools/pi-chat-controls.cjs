// Adapt the pinned, transpiled workspace without copying its entire composer into the bridge.
module.exports = function gateSessionControls(file, source) {
  const changes = file === 'components/ChatWindow.tsx' ? [
    ['const sessionBusy = agentRunning || bashRunning;', 'const sessionBusy = agentRunning || bashRunning;\n    const controls = useSessionControls(session?.id ?? sessionIdRef.current);'],
    ['registerAbortHandler(sessionBusy ?', 'registerAbortHandler(sessionBusy && controls.abort ?'],
    ['[panel, sessionBusy, handleAbort]', '[panel, sessionBusy, controls.abort, handleAbort]'],
    ['onSend={handleSend} onAbort={handleAbort}', 'onSend={controls.prompt && !sessionBusy ? handleSend : undefined} onAbort={controls.abort ? handleAbort : undefined}'],
    ['agentRunning ? handleSteer', 'agentRunning && controls.steer ? handleSteer'],
    ['agentRunning ? handleFollowUp', 'agentRunning && controls.followUp ? handleFollowUp'],
    ['session || isNew ? handleCompact', 'controls.compact && !sessionBusy ? handleCompact'],
    ['onAbortCompaction={handleAbortCompaction}', 'onAbortCompaction={controls.abort ? handleAbortCompaction : undefined}'],
    ['options.recoverTruncation ? handleCompact', 'options.recoverTruncation && controls.compact && !sessionBusy ? handleCompact'],
    ['disabled: sessionBusy || isStreaming || isCompacting, send: handleSend', 'disabled: !controls.prompt || sessionBusy || isStreaming || isCompacting, send: handleSend'],
  ] : file === 'components/ChatInput.tsx' ? [
    ['const builtinAllowed = !isStreaming', `if (!onCompact && /^\\/compact(?:\\s|$)/i.test(msg)) {
            workspaceContext().notify("此對話目前不支援壓縮。");
            return;
        }
        if (!onSend) return;
        const builtinAllowed = !isStreaming`],
    ['runBuiltinCommand, onSend, clearInput', 'runBuiltinCommand, onCompact, onSend, clearInput'],
    ['const builtinCommands = isStreaming', 'const builtinCommands = !onCompact ? [] : isStreaming'],
    ['onClick={handleSend} disabled={!value.trim() && !attachedImages.length}', 'onClick={handleSend} disabled={!onSend || (!value.trim() && !attachedImages.length)}'],
    ['{(!isStreaming || isCompacting) && onCompact &&', '{(isCompacting ? onAbortCompaction : !isStreaming && onCompact) &&'],
    ['{isStreaming && (<button onClick={onAbort}', '{isStreaming && onAbort && (<button onClick={onAbort}'],
  ] : [];
  for (const [before, after] of changes) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) throw Error('Review upstream composer: ' + before);
    source = source.replace(before, () => after);
  }
  if (file === 'components/ChatWindow.tsx') source = 'import { useSessionControls } from "../../../../components/bot/pi-chat/runtime";\n' + source;
  return source;
};
