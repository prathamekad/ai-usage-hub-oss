import type { ReactElement } from 'react';

export type NavPage = 'overview' | 'usage' | 'activity' | 'providers' | 'billing' | 'subscriptions' | 'settings';

const pathFor = (page: NavPage): string => {
  switch (page) {
    case 'overview':
      return 'M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z';
    case 'usage':
      return 'M5 19V5m0 14h14M8 15l3.2-3.8 2.4 2.2L18 8';
    case 'activity':
      return 'M3 18V6m0 12h18M6 13l4-5 4 3 4-6';
    case 'providers':
      return 'M8 8a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm8 0a3 3 0 1 0-3-3 3 3 0 0 0 3 3zM4.5 19v-1.2A3.3 3.3 0 0 1 7.8 14.5h.4a3.3 3.3 0 0 1 3.3 3.3V19m4.2 0v-1.2a3.3 3.3 0 0 1 3.3-3.3h.4A3.3 3.3 0 0 1 22.7 17.8V19';
    case 'billing':
      return 'M5 7.5h14v11H5zM5 7.5 7.2 4.5h9.6L19 7.5M9 12.5h6';
    case 'subscriptions':
      return 'M8 5h8l3 3v11H5V8l3-3zm0 6h8m-8 4h5';
    case 'settings':
      return 'M12 15.2a3.2 3.2 0 1 0-3.2-3.2A3.2 3.2 0 0 0 12 15.2zM4.8 12h1.6m11.2 0h1.6M12 4.8v1.6m0 11.2v1.6M6.9 6.9l1.1 1.1m8 8 1.1 1.1m0-10.2-1.1 1.1m-8 8-1.1 1.1';
    default:
      return 'M5 12h14';
  }
};

export const NavIcon = ({ page, active }: { page: NavPage; active: boolean }): ReactElement => (
  <svg className="nav-svg" viewBox="0 0 24 24" aria-hidden="true" data-active={active ? 'true' : 'false'}>
    <path d={pathFor(page)} fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" />
  </svg>
);
