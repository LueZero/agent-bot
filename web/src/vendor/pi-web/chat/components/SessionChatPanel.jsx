import { platformFetch as fetch } from "../../../../components/bot/pi-chat/transport";
"use client";
import { useEffect, useRef, useState } from "react";
import { ChatWindow } from "./ChatWindow";
import { useI18n } from "../hooks/useI18n";
const RETRY_MS = 1000;
/**
 * A subagent's or side chat's right-panel tab: the chat, scoped to that
 * session. It is never the page's main chat: no URL, no sidebar row, and the
 * page's global shortcuts stay with the main chat. Info is fetched here because
 * a tab opens by id, and again while a run just started has no session to read.
 */
export function SessionChatPanel({ sessionId, running, ...chatProps }) {
    const { t } = useI18n();
    const [info, setInfo] = useState(null);
    const [state, setState] = useState("loading");
    // Edit from here, dropped files and a failed send's text all reach the composer through this.
    const chatInputRef = useRef(null);
    useEffect(() => {
        const controller = new AbortController();
        let retry;
        const load = async () => {
            try {
                const res = await fetch(`/pi-native-api/sessions/${encodeURIComponent(sessionId)}`, { signal: controller.signal, cache: "no-store" });
                if (res.status === 404) {
                    setState("missing");
                    if (running)
                        retry = setTimeout(() => void load(), RETRY_MS);
                    return;
                }
                const data = await res.json();
                if (data.info)
                    setInfo(data.info);
                else
                    setState("error");
            }
            catch (error) {
                if (!(error instanceof Error && error.name === "AbortError"))
                    setState("error");
            }
        };
        void load();
        return () => {
            controller.abort();
            clearTimeout(retry);
        };
    }, [sessionId, running]);
    if (info) {
        return <ChatWindow {...chatProps} session={info} sessionRunning={running} newSessionCwd={null} newSessionDraftKey={null} chatInputRef={chatInputRef} panel/>;
    }
    return (<div role={state === "error" ? "alert" : undefined} style={{ padding: "24px 16px", color: "var(--text-dim)", fontSize: 12, textAlign: "center" }}>
      {t(state === "loading" || running ? "sessionPanel.loading" : state === "missing" ? "sessionPanel.missing" : "sessionPanel.error")}
    </div>);
}
