import { isBlockingExtensionUiRequest } from "./extension-ui-queue";
export function shouldShowBrowserNotification(attentionState = document) {
    return attentionState.visibilityState !== "visible" || !attentionState.hasFocus();
}
// The classification lives with the request queues (lib/extension-ui-queue.ts),
// where the server's awaiting-input snapshot shares it.
export { isBlockingExtensionUiRequest };
export function claimExtensionAttentionNotification(request, notifiedRequestIds) {
    if (!isBlockingExtensionUiRequest(request) || notifiedRequestIds.has(request.id))
        return false;
    notifiedRequestIds.add(request.id);
    return true;
}
function getBrowserEnvironment() {
    return {
        createWindowNotification: (title, options) => new Notification(title, options),
        getServiceWorkerRegistration: "serviceWorker" in navigator
            ? () => navigator.serviceWorker.getRegistration()
            : null,
    };
}
export async function showBrowserNotification(options, environment = getBrowserEnvironment()) {
    const notificationOptions = {
        body: options.body,
        ...(options.tag ? { tag: options.tag, renotify: true } : {}),
    };
    if (environment.getServiceWorkerRegistration) {
        try {
            const registration = await environment.getServiceWorkerRegistration();
            if (registration) {
                await registration.showNotification(options.title, {
                    ...notificationOptions,
                    // shownAt lets the service worker tell this completion's push from a later task's (#1515).
                    data: { url: options.sessionUrl, shownAt: Date.now() },
                });
                return "service-worker";
            }
        }
        catch {
            // Fall back to a page notification where the constructor is supported.
        }
    }
    try {
        const notification = environment.createWindowNotification(options.title, notificationOptions);
        notification.onclick = () => {
            notification.close();
            options.onClick();
        };
        return "window";
    }
    catch {
        // Most mobile browsers expose Notification but require service-worker delivery.
        return null;
    }
}
