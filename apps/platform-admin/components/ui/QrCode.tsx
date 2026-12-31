import { useMemo } from "react";
import { encode } from "uqr";

interface Props {
  readonly value: string;
  /** What the code holds, for screen readers. */
  readonly label: string;
  readonly size?: number;
}

/** A QR code drawn in the browser (no outside service), always dark on white. */
export function QrCode({ value, label, size = 200 }: Props) {
  const { path, modules } = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 4 });
    let d = "";
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { path: d, modules: qr.size };
  }, [value]);

  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${modules} ${modules}`}
      shapeRendering="crispEdges"
      className="rounded-control"
    >
      <rect width={modules} height={modules} fill="var(--color-qr-light)" />
      <path d={path} fill="var(--color-qr-dark)" />
    </svg>
  );
}
