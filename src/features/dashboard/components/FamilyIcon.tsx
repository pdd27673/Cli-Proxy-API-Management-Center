const spokes = (angles: number[], d: string, width?: number) =>
  angles.map((angle) => (
    <path key={angle} d={d} transform={`rotate(${angle} 12 12)`} strokeWidth={width} />
  ));

/** Monochrome family glyphs from the Astra design; they follow the surrounding text colour. */
export function FamilyIcon({ family, size = 21 }: { family: string; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {family === 'claude' ? (
        <>
          {spokes([0, 90, 182, 272], 'M12 12v-9', 2.45)}
          {spokes([28, 124, 211, 303], 'M12 12v-10', 2.45)}
          {spokes([58, 151, 240, 330], 'M12 12v-8.5', 2.45)}
        </>
      ) : family === 'gpt' ? (
        spokes([0, 60, 120, 180, 240, 300], 'M12 7.3 7.9 9.65v6.4a5 5 0 0 0 9.3 2.55')
      ) : (
        <path
          fill="currentColor"
          stroke="none"
          d="M12 0Q13 10.8 24 12 13 13.2 12 24 10.8 13 0 12 11 10.8 12 0"
        />
      )}
    </svg>
  );
}
