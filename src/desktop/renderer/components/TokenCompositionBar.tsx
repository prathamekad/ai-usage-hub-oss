import type { ReactElement } from 'react';
import type { TokenComposition } from '../../shared/token-composition.ts';

const shareText = (share: number): string => `${(share * 100).toFixed(1)}%`;

export const TokenCompositionBar = ({ composition }: { composition: TokenComposition }): ReactElement => {
  if (composition.state === 'unavailable') {
    return <p className="composition-unavailable">{composition.reason}</p>;
  }
  const scope = composition.state === 'complete' ? 'of reported total' : 'of shown components';
  return (
    <div className="token-composition" data-state={composition.state}>
      <div className="token-composition-track" role="img" aria-label={composition.note}>
        {composition.parts.map((entry) => (
          entry.value <= 0 ? null : (
            <span
              key={entry.id}
              className="token-composition-seg"
              data-part={entry.id}
              style={{ width: `${entry.shareOfShown * 100}%` }}
              title={`${entry.label}: ${entry.text} · ${shareText(entry.shareOfShown)} ${scope}`}
            />
          )
        ))}
      </div>
      <ul className="token-composition-legend">
        {composition.parts.map((entry) => (
          <li key={entry.id}>
            <span className="token-composition-swatch" data-part={entry.id} />
            <span>{entry.label}</span>
            <strong>{entry.text}</strong>
            <span className="token-composition-share">{shareText(entry.shareOfShown)} {scope}</span>
          </li>
        ))}
      </ul>
      <p className="composition-note">{composition.note}</p>
    </div>
  );
};
