// The Koly mark: the counter and the coin. A solid block is split by a thin cut into a post and a body; a deep
// notch in the body is the counter's slot, and a small diamond coin sits in it, on its way in. An agent drops a
// small coin, Koly gives the answer. Colours come from CSS so the mark follows the theme.

export function Coin({ size = 28, turn = false, title }: { size?: number; turn?: boolean; title?: string }) {
  return (
    <svg
      className={turn ? "coin coin--turn" : "coin"}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      focusable="false"
    >
      <path className="coin__mark" d={MARK} />
      <path className="coin__coin" d={COIN} />
    </svg>
  );
}

// Post, then the body with its slot. The slot runs from the right edge (y 21 to 43) to a point at x 31.
export const MARK = "M9 9H22V55H9Z" + "M24.4 9H55V21L31 32L55 43V55H24.4Z";
// The coin: a diamond of half-diagonal 4.6 centred in the slot's mouth.
export const COIN = "M47.4 27.4L52 32L47.4 36.6L42.8 32Z";
