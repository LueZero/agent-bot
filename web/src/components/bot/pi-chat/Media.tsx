import { useEffect, useState, forwardRef, type ComponentProps } from 'react';
import { platformFetch, downloadNative } from './transport';
import { openInteractive } from './InteractiveFrame';
function useMedia(src: unknown) { const value = typeof src === 'string' ? src : '', owned = /^\/(?:pi-native-api|api)\/files\//.test(value), [url, setUrl] = useState<string | null>(null); useEffect(() => { setUrl(null); if (!owned)
    return; let object: string | undefined; const abort = new AbortController(); const requestUrl = new URL(value, location.origin); requestUrl.searchParams.set('type', 'download'); void platformFetch(requestUrl, { signal: abort.signal }).then(async (response) => { if (!response.ok)
    throw Error('Media unavailable'); const bytes = await response.blob(); if (!abort.signal.aborted) {
    object = URL.createObjectURL(bytes);
    setUrl(object);
} }).catch(() => { }); return () => { abort.abort(); if (object)
    URL.revokeObjectURL(object); }; }, [value, owned]); return owned ? url ?? undefined : value || undefined; }
export const NativeImg = forwardRef<HTMLImageElement, ComponentProps<'img'>>(function NativeImg({ src, ...props }, ref) { const value = useMedia(src); return <img {...props} ref={ref} src={value}/>; });
export const NativeAudio = forwardRef<HTMLAudioElement, ComponentProps<'audio'>>(function NativeAudio({ src, ...props }, ref) { return <audio {...props} ref={ref} src={useMedia(src)}/>; });
export const NativeVideo = forwardRef<HTMLVideoElement, ComponentProps<'video'>>(function NativeVideo({ src, ...props }, ref) { return <video {...props} ref={ref} src={useMedia(src)}/>; });
export const NativeIframe = forwardRef<HTMLIFrameElement, ComponentProps<'iframe'>>(function NativeIframe({ src, ...props }, ref) { return <iframe {...props} ref={ref} src={useMedia(src)}/>; });
export const NativeA = forwardRef<HTMLAnchorElement, ComponentProps<'a'>>(function NativeA({ href, onClick, download, ...props }, ref) { return <a {...props} ref={ref} href={href} download={download} onClick={event => { onClick?.(event); if (event.defaultPrevented || !href || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
    return; if (/^\/(?:pi-native-api|api)\/.*(?:type=download|export)/.test(href)) {
    event.preventDefault();
    void downloadNative(href, typeof download === 'string' ? download : undefined);
}
else if (/^https?:\/\//i.test(href)) {
    event.preventDefault();
    openInteractive(href);
}
else if (href.startsWith('/workspace/.pi-links/')) {
    event.preventDefault();
    dispatchEvent(new CustomEvent('pi-workspace:open-file', { detail: { path: href } }));
} }}/>; });
export default NativeImg;
