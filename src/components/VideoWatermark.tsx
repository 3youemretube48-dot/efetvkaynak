const WATERMARK_ROWS = [-2, -1, 0, 1, 2] as const;
const WATERMARK_COLS = [-3, -2, -1, 0, 1, 2, 3] as const;

interface VideoWatermarkProps {
  embedded?: boolean;
}

export function VideoWatermark({ embedded = false }: VideoWatermarkProps) {
  return (
    <div
      aria-hidden="true"
      data-testid="ipflix-video-watermark"
      data-watermark-mode={embedded ? 'embedded' : 'fullscreen'}
      className={`ipflix-video-watermark ${embedded ? 'ipflix-video-watermark--embedded' : ''}`}
    >
      <div className="ipflix-video-watermark-stage">
        {WATERMARK_ROWS.map((row) => {
          const isStaggered = Math.abs(row) % 2 === 1;
          return (
            <div
              key={row}
              className={`ipflix-video-watermark-row ${
                isStaggered ? 'ipflix-video-watermark-row--stagger' : ''
              }`}
            >
              {WATERMARK_COLS.map((col) => (
                <span key={`${row}-${col}`} className="ipflix-video-watermark-mark">
                  EFE HDTV
                </span>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
