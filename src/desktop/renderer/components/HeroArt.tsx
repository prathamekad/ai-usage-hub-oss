import type { ReactElement } from 'react';

/**
 * Paired day and night artwork. CSS shows one scene from the active theme.
 * Both scenes share the same hill silhouette so the switch feels intentional.
 */
export const HeroArt = (): ReactElement => (
  <div className="hero-art-stack">
    <svg className="hero-art hero-art-day" viewBox="0 0 440 180" preserveAspectRatio="xMaxYMax slice">
      <defs>
        <linearGradient id="day-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f6e7cf" />
          <stop offset="0.55" stopColor="#d7e4f2" />
          <stop offset="1" stopColor="#c5d7ea" />
        </linearGradient>
        <linearGradient id="day-hill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#8eafc4" />
          <stop offset="1" stopColor="#6d93ab" />
        </linearGradient>
      </defs>
      <rect width="440" height="180" fill="url(#day-sky)" />
      <circle cx="318" cy="48" r="18" fill="#e7b15a" />
      <circle cx="318" cy="48" r="30" fill="#e7b15a" opacity="0.18" />
      <path d="M250 180c28-46 62-68 108-68s78 24 108 68z" fill="url(#day-hill)" opacity="0.85" />
      <path d="M300 180c22-34 48-50 82-50 28 0 52 14 74 42V180z" fill="#5f849c" opacity="0.55" />
    </svg>
    <svg className="hero-art hero-art-night" viewBox="0 0 440 180" preserveAspectRatio="xMaxYMax slice">
      <defs>
        <linearGradient id="night-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1c2a44" />
          <stop offset="1" stopColor="#121820" />
        </linearGradient>
      </defs>
      <rect width="440" height="180" fill="url(#night-sky)" />
      <circle cx="86" cy="36" r="1.2" fill="#d7e2f2" />
      <circle cx="140" cy="58" r="1" fill="#d7e2f2" />
      <circle cx="210" cy="28" r="1.1" fill="#d7e2f2" />
      <circle cx="250" cy="64" r="0.9" fill="#d7e2f2" />
      <circle cx="332" cy="46" r="14" fill="#e7eef8" />
      <circle cx="338" cy="42" r="12" fill="#1c2a44" />
      <path d="M250 180c28-46 62-68 108-68s78 24 108 68z" fill="#24344c" />
      <path d="M300 180c22-34 48-50 82-50 28 0 52 14 74 42V180z" fill="#1a283c" />
    </svg>
  </div>
);
