/** Local-hour greeting. No personal name is invented. */
export const timeOfDayGreeting = (localHour: number): string => {
  if (!Number.isFinite(localHour)) return 'Welcome back';
  const hour = Math.floor(localHour);
  if (hour < 0 || hour > 23) return 'Welcome back';
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 17) return 'Good afternoon';
  if (hour >= 17 && hour < 22) return 'Good evening';
  return 'Good night';
};
