export function BrandMark({ size = 30 }: { size?: number }) {
  return <img src="/agent-bot.svg" alt="" aria-hidden="true" width={size} height={size} className="ab-brand-mark" />;
}
export function Brand() { return <span className="ab-brand"><BrandMark /><span>Agent Bot</span></span>; }
